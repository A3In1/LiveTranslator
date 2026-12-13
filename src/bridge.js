// The heart of the translator: pairs the ConversationRelay WebSockets of the two call legs
// and routes each person's speech, translated, to the other person.
//
// Modes (phases of the MVP plan):
//   echo   — phase 1: one leg, your words are read back to you.
//   single — phase 2: one leg, you hear your words translated (LANG_A → LANG_B).
//   bridge — phases 3+: two legs, A ⇄ B translated both ways.
const crypto = require('crypto');
const { createPhrasebook } = require('./phrases');
const { guardTranslator } = require('./guard');

function createBridge({ config, translate, hangup = async () => {}, latency, log = console, requireToken = true, summarizer }) {
  const sessions = new Map(); // callSid -> session
  const outbound = new Map(); // A's callSid -> B's callSid (known before B answers)
  const tokens = new Map(); // one-time WebSocket token -> { exp, sid }
  const aiNotice = config.aiNotice ?? { enabled: false, text: {} };
  const phrasebook = createPhrasebook(translate, { aiNotice: aiNotice.text });
  // Numbers are taken out before translation and put back exactly (GUARD=off to turn off).
  const translateTurn = config.guard === false ? translate : guardTranslator(translate);
  let turnCounter = 0;
  let convCounter = 0;
  // Languages without written-out lines get them translated now, so the first call doesn't wait.
  for (const lang of new Set([config.langA, config.langB].filter(Boolean))) phrasebook.warm(lang);

  // --- WebSocket access tokens: only legs started by our own TwiML may connect. ---
  function issueToken() {
    const now = Date.now();
    for (const [t, v] of tokens) if (v.exp < now) tokens.delete(t);
    const t = crypto.randomBytes(16).toString('hex');
    tokens.set(t, { exp: now + config.tokenTtlMs, sid: null });
    return t;
  }
  function checkToken(t, sid) {
    const v = t && tokens.get(t);
    if (!v || v.exp < Date.now()) return false;
    if (v.sid && v.sid !== sid) return false; // a token belongs to one call (reconnects of that call are fine)
    v.sid = sid;
    return true;
  }

  // --- speaking ---
  function send(s, msg) {
    if (s.ws.readyState === 1) s.ws.send(JSON.stringify(msg));
  }
  // Everything spoken to one listener plays in order, never interleaved.
  function enqueue(dst, job) {
    dst.queue = dst.queue.then(job).catch((err) => log.error('[queue]', err.message));
    return dst.queue;
  }
  // extra: per-message ConversationRelay options, e.g. { interruptible: false }.
  function sayNow(dst, text, extra) {
    send(dst, { type: 'text', token: text, last: true, ...extra });
  }
  function notice(sid, key, extra) {
    const s = sessions.get(sid);
    if (!s) return Promise.resolve();
    const now = phrasebook.instant(key, s.listenLang);
    if (now) return enqueue(s, () => sayNow(s, now, extra));
    return enqueue(s, async () => sayNow(s, await phrasebook.get(key, s.listenLang), extra));
  }

  async function speakTurn(src, dst, text, from, to, history, promptAt) {
    const turn = ++turnCounter;
    const tStart = Date.now();
    const ac = new AbortController();
    dst.abort = ac;
    const timeout = new AbortController();
    const timeoutTimer = config.translateTimeoutMs > 0 && setTimeout(
      () => timeout.abort(new Error(`no translation after ${config.translateTimeoutMs} ms`)), config.translateTimeoutMs);
    const signal = AbortSignal.any([ac.signal, timeout.signal]);
    let sent = false;
    let filler = false;
    let firstTokenMs = null;
    let promptToFirstMs = null;
    let outcome = 'ok';
    const fillerTimer = config.fillerMs > 0 && setTimeout(() => {
      const line = phrasebook.instant('oneMoment', to);
      if (!sent && !signal.aborted && line) { sayNow(dst, line); filler = true; }
    }, config.fillerMs);
    try {
      for await (const token of translateTurn(text, from, to, history, signal)) {
        if (signal.aborted) break;
        if (!sent) {
          const now = Date.now();
          firstTokenMs = now - tStart;
          promptToFirstMs = now - promptAt;
          sent = true;
        }
        send(dst, { type: 'text', token, last: false });
      }
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      if (!sent) throw new Error('empty translation');
    } catch (err) {
      if (ac.signal.aborted) outcome = 'interrupted';
      else if (signal.aborted) outcome = 'timeout';
      else outcome = 'error';
      if (outcome !== 'interrupted') log.error(`[translate] ${outcome}: ${err?.message ?? err}`);
    } finally {
      if (fillerTimer) clearTimeout(fillerTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (sent) send(dst, { type: 'text', token: '', last: true });
      if (dst.abort === ac) dst.abort = null;
    }
    // The speaker is asked to repeat; the call carries on.
    if (outcome === 'error' || outcome === 'timeout') notice(src.sid, 'repeat');
    latency?.record({
      mode: config.mode, turn, from, to, chars: text.length, outcome, filler,
      queueMs: tStart - promptAt, firstTokenMs, promptToFirstMs, totalMs: Date.now() - promptAt,
    });
  }

  function relay(sid, text, promptAt = Date.now()) {
    const src = sessions.get(sid);
    if (!src || !text?.trim()) return;
    text = text.trim();
    log.log(`[${sid} ${src.lang}] ${text}`);
    if (config.mode === 'echo') return enqueue(src, () => sayNow(src, text));

    let dst = src;
    if (config.mode === 'bridge') {
      dst = sessions.get(src.peer);
      if (!dst) return src.peerGone ? undefined : notice(sid, 'peerNotJoined');
    }
    const history = [...src.history];
    src.history.push(`${src.lang}: ${text}`);
    src.conv.lines.push({ role: src.role, lang: src.lang, text });
    while (src.history.length > config.historyTurns) src.history.shift();
    return enqueue(dst, () => speakTurn(src, dst, text, src.lang, dst.listenLang, history, promptAt));
  }

  // Ends a call after whatever it is being told has had time to play.
  function goodbye(sid, key) {
    const s = sessions.get(sid);
    if (!s) return;
    s.peerGone = true;
    notice(sid, key).then(() => setTimeout(() => hangup(sid), config.goodbyeMs));
  }

  function setup(ws, msg) {
    const sid = msg.callSid;
    const p = msg.customParameters || {};
    if (requireToken && !checkToken(p.token, sid)) {
      log.error(`[ws] rejected connection for ${sid}: missing or invalid token`);
      ws.close(1008, 'invalid token');
      return null;
    }
    const lang = p.lang || config.langA;
    const s = {
      sid, ws, lang,
      listenLang: p.ttsLang || lang,
      peer: p.peer || outbound.get(sid),
      role: p.role || 'A', num: p.num || '',
      history: [], queue: Promise.resolve(), abort: null, peerGone: false,
      conv: { id: `conv-${++convCounter}`, legs: [], lines: [], ended: false },
    };
    const old = sessions.get(sid);
    if (old) { // the same call reconnected: keep its conversation
      s.history = old.history;
      s.peer = old.peer;
      s.conv = old.conv;
      old.abort?.abort();
    } else s.conv.legs.push({ sid, role: s.role, num: s.num, lang: s.listenLang });
    sessions.set(sid, s);
    log.log(`[ws] ${sid} connected (${config.mode}, speaks ${s.lang}, hears ${s.listenLang})`);
    phrasebook.warm?.(s.listenLang);

    // Each person first hears, in their own language, that an AI translates the call.
    // It can't be cut off by talking over it; what they say meanwhile is still translated
    // for the other person, and anything for this listener plays right after it.
    // Not in echo mode (nothing is translated) and not again when the same call reconnects.
    if (aiNotice.enabled && config.mode !== 'echo' && !old) notice(sid, 'aiNotice', { interruptible: false });

    if (config.mode === 'echo') notice(sid, 'echoReady');
    else if (config.mode === 'single') notice(sid, 'singleReady');
    else if (!old) {
      const peer = sessions.get(s.peer);
      if (peer) {
        peer.peer = sid;
        s.history = peer.history; // one shared context per conversation
        peer.conv.legs.push(...s.conv.legs);
        s.conv = peer.conv;
        notice(s.peer, 'peerJoined');
        notice(sid, 'onCall');
      } else {
        notice(sid, 'waitForPeer');
      }
    }
    return sid;
  }

  function closed(sid, ws) {
    const s = sessions.get(sid);
    if (!s || s.ws !== ws) return; // unknown, or an older socket of a reconnected call
    sessions.delete(sid);
    outbound.delete(sid);
    s.abort?.abort();
    log.log(`[ws] ${sid} closed`);
    // After the call, each person gets a short summary in their language (not for echo tests).
    if (!s.conv.ended && config.mode !== 'echo') {
      s.conv.ended = true;
      summarizer?.onCallEnd(s.conv).catch((err) => log.error('[summary]', err.message));
    }
    if (config.mode !== 'bridge' || s.peerGone) return;
    if (sessions.has(s.peer)) goodbye(s.peer, 'peerLeft');
    else if (s.peer) hangup(s.peer); // B is still ringing: cancel it
  }

  // Called from Twilio's status callback when B's call ends without being answered.
  function noAnswer(aSid) {
    if (sessions.has(aSid)) goodbye(aSid, 'peerNoAnswer');
    else hangup(aSid);
  }

  function attach(ws) {
    let sid;
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === 'setup') { sid = setup(ws, msg) ?? undefined; return; }
      if (!sid) return; // nothing is accepted before a valid setup
      switch (msg.type) {
        case 'prompt':
          if (msg.last === false) return; // partial transcript; wait for the final one
          relay(sid, msg.voicePrompt);
          break;
        case 'interrupt': // the listener talked over the playback: stop generating it
          sessions.get(sid)?.abort?.abort();
          break;
        case 'error':
          log.error(`[relay error ${sid}]`, msg.description);
          break;
        default: // dtmf, info: not used yet
      }
    });
    ws.on('close', () => { if (sid) closed(sid, ws); });
    ws.on('error', (err) => log.error('[ws]', err.message));
  }

  // Waits until everything queued for every listener has been sent (tests and simulator).
  async function settle() {
    let before;
    do {
      before = [...sessions.values()].map((s) => s.queue);
      await Promise.all(before);
    } while ([...sessions.values()].some((s, i) => s.queue !== before[i]));
  }

  return { attach, sessions, outbound, issueToken, notice, noAnswer, relay, settle, phrasebook };
}

module.exports = { createBridge };

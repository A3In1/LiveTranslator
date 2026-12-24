// The heart of the translator: pairs the ConversationRelay WebSockets of the two call legs
// and routes each person's speech, translated, to the other person.
//
// Modes (phases of the MVP plan):
//   echo   — phase 1: one leg, your words are read back to you.
//   single — phase 2: one leg, you hear your words translated (LANG_A → LANG_B).
//   bridge — phases 3+: two legs, A ⇄ B translated both ways.
const { createCallPhrasebook } = require('./phrases');
const { guardTranslator } = require('./guard');
const { createTokenStore } = require('./tokens');
const { enqueue: enqueueOn, settle: settleAll } = require('./queue');
const { parseMessage } = require('./util');
const { newUsage, addLlm, legEnded } = require('./costs');

function createBridge({ config, translate, hangup = async () => {}, latency, log = console, requireToken = true, summarizer, costs }) {
  const sessions = new Map(); // callSid -> session
  const outbound = new Map(); // A's callSid -> B's callSid (known before B answers)
  // WebSocket access tokens: only legs started by our own TwiML may connect.
  const tokens = createTokenStore({ ttlMs: config.tokenTtlMs });
  const aiNotice = config.aiNotice ?? { enabled: false, text: {} };
  const phrasebook = createCallPhrasebook(config, translate);
  // Numbers are taken out before translation and put back exactly (GUARD=off to turn off).
  const translateTurn = config.guard === false ? translate : guardTranslator(translate);
  const enqueue = (dst, job) => enqueueOn(dst, job, log);
  let turnCounter = 0;
  let convCounter = 0;

  // --- speaking ---
  function send(s, msg) {
    if (s.ws.readyState === 1) s.ws.send(JSON.stringify(msg));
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
      const onUsage = (u) => addLlm(src.conv.usage, u);
      for await (const token of translateTurn(text, from, to, history, signal, { onUsage })) {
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
    if (!src || typeof text !== 'string' || !text.trim()) return;
    text = text.trim();
    // What people say holds addresses and codes: only printed with LOG_TRANSCRIPTS=on.
    log.log(`[${sid} ${src.lang}] ${config.logTranscripts ? text : `(${text.length} chars)`}`);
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
    const p = msg.customParameters && typeof msg.customParameters === 'object' ? msg.customParameters : {};
    if (typeof sid !== 'string' || !sid || (requireToken && !tokens.check(p.token, sid))) {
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
      conv: { id: `conv-${++convCounter}`, legs: [], lines: [], ended: false, usage: newUsage() },
    };
    const old = sessions.get(sid);
    if (old) { // the same call reconnected: keep its conversation
      s.history = old.history;
      s.peer = old.peer;
      s.conv = old.conv;
      old.abort?.abort();
    } else s.conv.legs.push({ sid, role: s.role, num: s.num, lang: s.listenLang, startedAt: Date.now() });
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
      s.conv.summaryDone = summarizer?.onCallEnd(s.conv).catch((err) => log.error('[summary]', err.message));
    }
    legEnded(s.conv, sid, { costs, pipeline: 'relay', mode: config.mode, model: config.groq.model, log });
    if (config.mode !== 'bridge' || s.peerGone) return;
    if (sessions.has(s.peer)) goodbye(s.peer, 'peerLeft');
    else if (s.peer) hangup(s.peer); // B is still ringing: cancel it
  }

  // Called from Twilio's status callback when B's call ends without being answered.
  function noAnswer(aSid) {
    if (sessions.has(aSid)) goodbye(aSid, 'peerNoAnswer');
    else hangup(aSid);
  }

  function onMessage(ws, msg, sid) {
    if (msg.type === 'setup') return sid ? sid : setup(ws, msg) ?? undefined; // one setup per socket
    if (!sid) return sid; // nothing is accepted before a valid setup
    switch (msg.type) {
      case 'prompt':
        if (msg.last === false) return sid; // partial transcript; wait for the final one
        relay(sid, msg.voicePrompt);
        break;
      case 'interrupt': // the listener talked over the playback: stop generating it
        sessions.get(sid)?.abort?.abort();
        break;
      case 'error':
        log.error(`[relay error ${sid}]`, String(msg.description ?? '').slice(0, 300));
        break;
      default: // dtmf, info: not used yet
    }
    return sid;
  }

  function attach(ws) {
    let sid;
    // A socket that doesn't identify itself soon is closed, so idle strangers can't hold connections.
    const setupTimer = setTimeout(() => { if (!sid) ws.close(1008, 'no setup'); }, config.security?.setupTimeoutMs ?? 10000);
    setupTimer.unref?.();
    ws.on('message', (raw) => {
      const msg = parseMessage(raw);
      if (!msg) return;
      try { sid = onMessage(ws, msg, sid); } catch (err) { log.error(`[ws ${sid ?? 'new'}]`, err.message); }
    });
    ws.on('close', () => { clearTimeout(setupTimer); if (sid) closed(sid, ws); });
    ws.on('error', (err) => log.error('[ws]', err.message));
  }

  // Calls in progress (one per caller), for the limit on calls at once.
  const activeCalls = () => [...sessions.values()].filter((s) => s.role === 'A').length;

  return {
    attach, sessions, outbound, issueToken: tokens.issue, notice, noAnswer, relay, activeCalls, phrasebook,
    settle: () => settleAll(sessions),
  };
}

module.exports = { createBridge };

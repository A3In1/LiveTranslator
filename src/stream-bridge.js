// The streaming pipeline (PIPELINE=stream): each call leg is a Twilio Media Stream, so the server
// handles the audio itself instead of ConversationRelay.
//
//   caller audio (8 kHz mu-law) → Sarvam Saaras v4 (partials) → clause cutter → number guard
//     → Groq, one clause at a time → Sarvam Bulbul v4 Flash (8 kHz mu-law) → the other caller
//
// The listener hears the first clause while the speaker is still talking. Everything for one listener
// plays in order. If the listener talks over a translation, it stops (Twilio's buffer is cleared).
// The AI notice plays in full. Each phone number's language is remembered; an unknown number's
// language is detected from the first thing the person says. After the call each person gets a summary.
//
// Modes, as in the relay pipeline: echo (hear yourself back), single (hear yourself translated), bridge.
const { EventEmitter } = require('events');
const { createCallPhrasebook, base } = require('./phrases');
const { createClauseCutter } = require('./clauses');
const { guardTranslator } = require('./guard');
const { rms, durationMs } = require('./media/mulaw');
const { matchLang, detectByScript } = require('./langs');
const { createTokenStore } = require('./tokens');
const { enqueue: enqueueOn, settle: settleAll } = require('./queue');
const { sleep, parseMessage } = require('./util');
const { newUsage, addLlm, legEnded } = require('./costs');

// Twilio sends 20 ms frames (160 bytes). Anything far bigger in one message is not a phone call.
const MAX_FRAME_BYTES = 8000; // 1 s of audio

// A queue of clauses that the output side reads in order while the speaker is still adding to it.
function clauseQueue() {
  const items = [];
  let closed = false;
  let wake = null;
  return {
    push(x) { items.push(x); wake?.(); },
    close() { closed = true; wake?.(); },
    get closed() { return closed; },
    async *[Symbol.asyncIterator]() {
      let i = 0;
      while (true) {
        if (i < items.length) { yield items[i++]; continue; }
        if (closed) return;
        await new Promise((r) => { wake = r; });
        wake = null;
      }
    },
  };
}

function createStreamBridge({
  config, translate, stt, tts, hangup = async () => {}, latency, directory, summarizer, costs,
  log = console, requireToken = true,
}) {
  const sc = config.stream;
  const sessions = new Map(); // callSid -> leg
  const outbound = new Map(); // A's callSid -> B's callSid
  const tokens = createTokenStore({ ttlMs: config.tokenTtlMs }); // one-time tokens, as in the relay pipeline
  const events = new EventEmitter(); // for the simulator and tests: 'say', 'transcript', 'lang', 'turn'
  const aiNotice = config.aiNotice ?? { enabled: false, text: {} };
  const phrasebook = createCallPhrasebook(config, translate);
  const enqueue = (leg, job) => enqueueOn(leg, job, log);
  let turnCounter = 0;
  let convCounter = 0;

  // --- audio out ---
  function sendJson(leg, msg) {
    if (leg.ws.readyState === 1) leg.ws.send(JSON.stringify({ streamSid: leg.streamSid, ...msg }));
  }
  function sendAudio(leg, buf) {
    sendJson(leg, { event: 'media', media: { payload: buf.toString('base64') } });
    const now = Date.now();
    leg.playingUntil = Math.max(leg.playingUntil, now) + durationMs(buf.length);
  }

  // Speaks text to a leg. Returns { firstAudioAt, ttsStartAt } or throws.
  async function speak(leg, text, { signal, fixed = false, kind = 'line' } = {}) {
    const ttsStartAt = Date.now();
    let firstAudioAt = null;
    events.emit('say', { sid: leg.sid, role: leg.role, lang: leg.listenLang, text, kind, fixed });
    const usage = leg.conv?.usage.tts;
    if (usage) usage.chars += text.length; // Sarvam bills the characters sent, even if cut off
    for await (const chunk of leg.tts.synth(text, { lang: leg.listenLang, signal })) {
      if (signal?.aborted) break;
      if (!firstAudioAt) firstAudioAt = Date.now();
      if (usage) usage.seconds += durationMs(chunk.length) / 1000;
      sendAudio(leg, chunk);
      if (fixed) leg.fixedUntil = leg.playingUntil; // talking over it does not cut it off
    }
    sendJson(leg, { event: 'mark', mark: { name: `${kind}-${++leg.marks}` } });
    return { ttsStartAt, firstAudioAt };
  }

  function notice(sid, key, { fixed = false } = {}) {
    const leg = sessions.get(sid);
    if (!leg) return Promise.resolve();
    return enqueue(leg, async () => {
      const text = phrasebook.instant(key, leg.listenLang) ?? await phrasebook.get(key, leg.listenLang);
      try { await speak(leg, text, { fixed, kind: key }); } catch (err) { log.error(`[tts] ${key}: ${err.message}`); }
    });
  }

  // The listener talked over what they were hearing: stop it and clear what Twilio still has queued.
  function bargeIn(leg) {
    const now = Date.now();
    if (!sc.bargeIn || now >= leg.playingUntil || now < leg.fixedUntil) return;
    // The audio may all have been sent already and only be waiting in Twilio's buffer, so clear even
    // when nothing is being generated any more.
    leg.abort?.abort(new Error('interrupted'));
    sendJson(leg, { event: 'clear' });
    leg.playingUntil = now;
    log.log(`[barge-in] ${leg.sid} talked over the playback`);
  }

  // --- language ---
  function learnLanguage(leg, detected) {
    if (leg.lang || !detected) return;
    const lang = matchLang(detected, sc.detectLangs);
    if (!lang) return;
    leg.lang = lang;
    if (!leg.listenFixed) leg.listenLang = lang;
    leg.stt.setLanguage(lang);
    if (leg.num) directory?.set(leg.num, lang);
    const c = leg.conv.legs.find((l) => l.sid === leg.sid);
    if (c) c.lang = leg.listenLang;
    log.log(`[lang] ${leg.sid} speaks ${lang}${leg.num ? ' (remembered for this number)' : ''}`);
    events.emit('lang', { sid: leg.sid, role: leg.role, lang });
  }

  // --- speech in ---
  function listenerFor(src) {
    if (config.mode !== 'bridge') return src;
    return sessions.get(src.peer) || null;
  }

  function startTurn(src, now) {
    const dst = listenerFor(src);
    if (!dst) {
      if (!src.peerGone && !src.toldNotJoined) { src.toldNotJoined = true; notice(src.sid, 'peerNotJoined'); }
      return null;
    }
    const turn = {
      id: ++turnCounter, src, dst, clauses: clauseQueue(), parts: [], sources: [],
      history: [...src.conv.history], items: [],
      t: { speechStart: src.speechStartAt ?? now, firstClause: null, final: null, speechEnd: null },
    };
    const job = () => playTurn(turn);
    enqueue(dst, job);
    return turn;
  }

  function translateClause(turn, text) {
    const { src, dst } = turn;
    const from = src.lang || src.guessLang || 'the language the speaker uses';
    const to = dst.listenLang;
    const startedAt = Date.now();
    if (config.mode === 'echo' || base(from) === base(to)) {
      return Promise.resolve({ text, startedAt, doneAt: startedAt, firstTokenAt: startedAt });
    }
    const context = turn.sources.length ? [...turn.history, `${from}: ${turn.sources.join(' ')}`] : turn.history;
    const ac = new AbortController();
    const timer = config.translateTimeoutMs > 0 && setTimeout(() => ac.abort(new Error(`no translation after ${config.translateTimeoutMs} ms`)), config.translateTimeoutMs);
    const t = config.guard !== false ? guardTranslator(translate, { onItems: (items) => turn.items.push(...items) }) : translate;
    return (async () => {
      let out = '';
      let firstTokenAt = null;
      try {
        const onUsage = (u) => addLlm(src.conv.usage, u);
        for await (const tok of t(text, from, to, context, ac.signal, { onUsage })) { firstTokenAt ??= Date.now(); out += tok; }
      } finally { if (timer) clearTimeout(timer); }
      out = out.trim();
      if (!out) throw new Error('empty translation');
      return { text: out, startedAt, firstTokenAt, doneAt: Date.now() };
    })();
  }

  function addClause(src, text, now) {
    if (!text.trim()) return;
    if (!src.turn) src.turn = startTurn(src, now);
    const turn = src.turn;
    if (!turn) return;
    turn.t.firstClause ??= now;
    const p = translateClause(turn, text);
    p.catch(() => {}); // handled when played
    turn.sources.push(text);
    turn.clauses.push({ text, at: now, translation: p });
    events.emit('clause', { sid: src.sid, text });
  }

  function finishUtterance(src, finalText, now) {
    const turn = src.turn;
    src.turn = null;
    src.speechStartAt = null;
    src.toldNotJoined = false;
    if (!turn) return;
    turn.t.final = now;
    turn.t.speechEnd = src.lastVoiceAt ?? now;
    const full = finalText || turn.sources.join(' ');
    src.conv.history.push(`${src.lang || 'unknown'}: ${full}`);
    while (src.conv.history.length > config.historyTurns) src.conv.history.shift();
    turn.full = full;
    turn.clauses.close();
  }

  async function playTurn(turn) {
    const { src, dst } = turn;
    const ac = new AbortController();
    dst.abort = ac;
    const jobStart = Date.now();
    let outcome = 'ok';
    let firstSent = null;
    let lastClauseSent = null;
    let first = null; // timings of the first clause
    const said = [];
    try {
      for await (const clause of turn.clauses) {
        if (ac.signal.aborted) break;
        let tr;
        try { tr = await clause.translation; } catch (err) {
          outcome = /no translation after/.test(err.message) ? 'timeout' : 'error';
          log.error(`[translate] ${outcome}: ${err.message}`);
          break;
        }
        if (ac.signal.aborted) break;
        const r = await speak(dst, tr.text, { signal: ac.signal, kind: 'turn' });
        said.push(tr.text);
        first ??= { cut: clause.at, translated: tr.doneAt, firstToken: tr.firstTokenAt, ttsStart: r.ttsStartAt, audio: r.firstAudioAt };
        firstSent ??= r.firstAudioAt;
        lastClauseSent = r.firstAudioAt;
      }
      if (ac.signal.aborted) outcome = 'interrupted';
    } catch (err) {
      if (ac.signal.aborted) outcome = 'interrupted';
      else { outcome = 'error'; log.error(`[speak] ${err.message}`); }
    } finally {
      if (dst.abort === ac) dst.abort = null;
    }
    if (outcome === 'error' || outcome === 'timeout') notice(src.sid, 'repeat');
    // Wait for the whole utterance, so the record has its end of speech (it may still be going on
    // when an interrupted turn stops).
    while (!turn.clauses.closed) await sleep(20);

    if (said.length) {
      src.conv.lines.push({ role: src.role, lang: src.lang, text: turn.full, translation: said.join(' '), to: dst.listenLang });
      for (const it of turn.items) src.conv.items.push({ role: src.role, ...it });
    }
    const t = turn.t;
    const rel = (x) => (x == null || t.speechEnd == null ? null : x - t.speechEnd);
    const rec = {
      pipeline: 'stream', mode: config.mode, turn: turn.id, from: src.lang, to: dst.listenLang,
      chars: (turn.full || '').length, clauses: turn.sources.length, outcome,
      // Headline numbers, measured from the end of the speaker's voice (local loudness detector):
      endToFirstAudioMs: rel(firstSent), // negative: the listener was already hearing the first clause
      endToLastClauseAudioMs: rel(lastClauseSent),
      // Stages
      sttFinalAfterEndMs: rel(t.final),
      firstClauseBeforeEndMs: t.firstClause != null && t.speechEnd != null ? t.speechEnd - t.firstClause : null,
      translateMs: first ? first.translated - first.cut : null,
      firstTokenMs: first?.firstToken != null ? first.firstToken - first.cut : null,
      ttsFirstAudioMs: first?.audio != null ? first.audio - first.ttsStart : null,
      queueMs: first ? Math.max(0, first.ttsStart - Math.max(first.translated, jobStart)) : null,
      promptToFirstMs: rel(lastClauseSent), // what the latency report's pass mark uses
      totalMs: Date.now() - (t.firstClause ?? jobStart),
    };
    latency?.record(rec);
    events.emit('turn', rec);
  }

  function onAudio(leg, buf) {
    const loud = rms(buf) > sc.vadThreshold;
    if (loud) leg.lastVoiceAt = Date.now();
    if (leg.conv) leg.conv.usage.stt.seconds += durationMs(buf.length) / 1000; // all of it is streamed to the recognizer
    leg.stt.write(buf);
  }

  function wireStt(leg) {
    const s = leg.stt;
    s.on('speechStart', () => {
      leg.speechStartAt ??= Date.now();
      bargeIn(leg);
    });
    s.on('partial', ({ text, language }) => {
      if (!leg.lang) { learnLanguage(leg, language); leg.guessLang ??= detectByScript(text); }
      events.emit('transcript', { sid: leg.sid, role: leg.role, text, final: false });
      if (!sc.clauses || config.mode === 'echo') return;
      const now = Date.now();
      for (const c of leg.cutter.partial(text)) addClause(leg, c, now);
    });
    s.on('final', ({ text, language }) => {
      if (!leg.lang) learnLanguage(leg, language || detectByScript(text));
      events.emit('transcript', { sid: leg.sid, role: leg.role, text, final: true });
      // What people say holds addresses and codes: only printed with LOG_TRANSCRIPTS=on.
      log.log(`[${leg.sid} ${leg.lang}] ${config.logTranscripts ? text : `(${String(text).length} chars)`}`);
      const now = Date.now();
      const rest = sc.clauses && config.mode !== 'echo' ? leg.cutter.final(text) : [text];
      for (const c of rest) addClause(leg, c, now);
      finishUtterance(leg, text, now);
    });
    s.on('error', (err) => log.error(`[stt ${leg.sid}] ${err.message}`));
  }

  // --- legs ---
  function newConv() {
    return { id: `conv-${++convCounter}`, legs: [], lines: [], items: [], history: [], ended: false, usage: newUsage() };
  }

  function setup(ws, start) {
    const sid = start.callSid;
    const p = start.customParameters && typeof start.customParameters === 'object' ? start.customParameters : {};
    if (typeof sid !== 'string' || !sid || (requireToken && !tokens.check(p.token, sid))) {
      log.error(`[media] rejected stream for ${sid}: missing or invalid token`);
      ws.close(1008, 'invalid token');
      return null;
    }
    // fallback: the language to use until this person's is known (the menu's guess for B).
    const roleDefault = p.fallback || (p.role === 'B' ? config.langB : config.langA);
    const known = p.lang || directory?.get(p.num) || null;
    const lang = known || (sc.detect ? null : roleDefault);
    const leg = {
      sid, ws, streamSid: start.streamSid, role: p.role || 'A', num: p.num || '',
      lang, listenLang: p.ttsLang || lang || roleDefault, listenFixed: !!p.ttsLang,
      peer: p.peer || outbound.get(sid), queue: Promise.resolve(), abort: null,
      playingUntil: 0, fixedUntil: 0, marks: 0, peerGone: false, turn: null,
      cutter: createClauseCutter({ minWords: sc.clauseMinWords }),
      lastVoiceAt: null, speechStartAt: null,
    };
    const old = sessions.get(sid);
    if (old) { // the same call's stream reconnected
      old.abort?.abort();
      old.stt.close(); old.tts.close();
      Object.assign(leg, { lang: old.lang, listenLang: old.listenLang, peer: old.peer, conv: old.conv });
    }
    leg.stt = stt.open({ lang: leg.lang, key: sid });
    leg.tts = tts.open({ lang: leg.listenLang });
    wireStt(leg);
    sessions.set(sid, leg);
    phrasebook.warm?.(leg.listenLang);
    log.log(`[media] ${sid} connected (${config.mode}, speaks ${leg.lang || `unknown, detecting; hears ${leg.listenLang} until then`}, hears ${leg.listenLang})`);

    if (!old) {
      const peer = config.mode === 'bridge' ? sessions.get(leg.peer) : null;
      leg.conv = peer ? peer.conv : newConv();
      leg.conv.legs.push({ sid, role: leg.role, num: leg.num, lang: leg.listenLang, startedAt: Date.now() });
      if (aiNotice.enabled && config.mode !== 'echo') notice(sid, 'aiNotice', { fixed: true });
      if (config.mode === 'echo') notice(sid, 'echoReady');
      else if (config.mode === 'single') notice(sid, 'singleReady');
      else if (peer) {
        peer.peer = sid;
        notice(peer.sid, 'peerJoined');
        notice(sid, 'onCall');
      } else notice(sid, 'waitForPeer');
    }
    return leg;
  }

  // Ends a call once what it is being told has finished playing.
  function goodbye(sid, key) {
    const leg = sessions.get(sid);
    if (!leg) return;
    leg.peerGone = true;
    notice(sid, key).then(async () => {
      await sleep(Math.max(0, leg.playingUntil - Date.now()) + 300);
      hangup(sid);
    });
  }

  function endConversation(conv) {
    if (!conv || conv.ended || config.mode === 'echo') return;
    conv.ended = true;
    conv.summaryDone = summarizer?.onCallEnd(conv).then((recs) => recs?.length && events.emit('summaries', recs)).catch((err) => log.error('[summary]', err.message));
  }

  function closed(sid, ws) {
    const leg = sessions.get(sid);
    if (!leg || leg.ws !== ws) return;
    sessions.delete(sid);
    outbound.delete(sid);
    leg.abort?.abort();
    leg.stt.close();
    leg.tts.close();
    leg.turn?.clauses.close();
    log.log(`[media] ${sid} closed`);
    endConversation(leg.conv);
    legEnded(leg.conv, sid, { costs, pipeline: 'stream', mode: config.mode, model: config.groq.model, log });
    if (config.mode !== 'bridge' || leg.peerGone) return;
    if (sessions.has(leg.peer)) goodbye(leg.peer, 'peerLeft');
    else if (leg.peer) hangup(leg.peer);
  }

  function noAnswer(aSid) {
    if (sessions.has(aSid)) goodbye(aSid, 'peerNoAnswer');
    else hangup(aSid);
  }

  // Twilio Media Streams messages: connected, start, media, mark, dtmf, stop.
  function onMessage(ws, msg, leg) {
    if (msg.event === 'start') {
      if (leg) return leg; // one start per socket
      const start = msg.start && typeof msg.start === 'object' ? msg.start : {};
      return setup(ws, { ...start, streamSid: msg.streamSid || start.streamSid });
    }
    if (!leg) return leg; // nothing is accepted before a valid start
    switch (msg.event) {
      case 'media': {
        const m = msg.media;
        if (!m || typeof m.payload !== 'string' || (m.track && m.track !== 'inbound')) break;
        const audio = Buffer.from(m.payload, 'base64');
        if (audio.length && audio.length <= MAX_FRAME_BYTES) onAudio(leg, audio);
        break;
      }
      case 'stop':
        ws.close();
        break;
      default: // mark (playback reached a mark), dtmf: not used yet
    }
    return leg;
  }

  function attach(ws) {
    let leg = null;
    // A socket that doesn't identify itself soon is closed, so idle strangers can't hold connections.
    const setupTimer = setTimeout(() => { if (!leg) ws.close(1008, 'no start'); }, config.security?.setupTimeoutMs ?? 10000);
    setupTimer.unref?.();
    ws.on('message', (raw) => {
      const msg = parseMessage(raw);
      if (!msg) return;
      try { leg = onMessage(ws, msg, leg); } catch (err) { log.error(`[media ${leg?.sid ?? 'new'}]`, err.message); }
    });
    ws.on('close', () => { clearTimeout(setupTimer); if (leg) closed(leg.sid, ws); });
    ws.on('error', (err) => log.error('[media ws]', err.message));
  }

  // Calls in progress (one per caller), for the limit on calls at once.
  const activeCalls = () => [...sessions.values()].filter((l) => l.role === 'A').length;

  return {
    attach, sessions, outbound, issueToken: tokens.issue, notice, noAnswer, activeCalls, phrasebook, events,
    settle: () => settleAll(sessions),
  };
}

module.exports = { createStreamBridge };

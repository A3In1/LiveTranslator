// HTTP webhooks for Twilio, and the WebSocket the active pipeline uses: /ws for ConversationRelay
// (PIPELINE=relay) or /media for Twilio Media Streams (PIPELINE=stream).
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const twilio = require('twilio');
const { createBridge } = require('./bridge');
const { createStreamBridge } = require('./stream-bridge');
const { relayTwiml, streamTwiml, sayTwiml } = require('./twiml');
const { createIvr, createIvrCalls, normalizeNumber } = require('./ivr');
const { base } = require('./phrases');
const { checkUpgradeSignature, createCallLimiter } = require('./security');
const { maskNumbers } = require('./util');

// ConversationRelay and Media Streams messages are a few KB at most (a 20 ms audio frame is ~300 bytes
// as JSON); the ws library's default limit is 100 MB.
const MAX_WS_MESSAGE_BYTES = 64 * 1024;

function createApp({ config, twilioClient, translate, latency, costs, log = console, stt, tts, directory, summarizer }) {
  async function hangup(sid) {
    if (!twilioClient || !sid) return;
    // in-progress calls take "completed", ringing ones need "canceled"
    for (const status of ['completed', 'canceled']) {
      try { return await twilioClient.calls(sid).update({ status }); } catch { /* try next */ }
    }
  }

  const stream = config.pipeline === 'stream';
  // Only the active pipeline is built, so the other one's WebSocket isn't open to the internet and
  // its system lines aren't translated twice.
  const bridge = stream
    ? createStreamBridge({ config, translate, stt, tts, hangup, latency, directory, summarizer, costs, log })
    : createBridge({ config, translate, hangup, latency, log, summarizer, costs });
  const sec = config.security ?? {};
  const limiter = createCallLimiter(sec);
  const ivrOn = config.ivr?.enabled && config.mode === 'bridge';
  const ivr = ivrOn && createIvr(config);
  const inMenu = ivrOn && createIvrCalls();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.urlencoded({ extended: false, limit: '20kb' }));

  // Rejects webhooks not signed by Twilio (skipped when no auth token is set, e.g. in the simulator;
  // server.js refuses to start for real calls without one).
  const verify = twilio.webhook(config.twilio.authToken || 'unset', {
    validate: !!config.twilio.authToken,
    host: config.publicHost,
    protocol: 'https',
  });

  app.get('/health', (req, res) => res.json({ ok: true, mode: config.mode, ...(stream && { pipeline: 'stream' }) }));

  // The TwiML for one call leg. role A is the caller, B the person dialed.
  // lang: what this person speaks; ttsLang: what they hear (single mode hears the other language).
  // pin: the person chose their language in the menu, so the stream pipeline doesn't detect it;
  // otherwise the stream pipeline only takes lang as the fallback until it knows better.
  function legTwiml({ role, num, lang, ttsLang, voice, peer, pin }) {
    const token = bridge.issueToken();
    if (stream) {
      // The stream pipeline looks the number up itself and can detect an unknown number's language,
      // so the language is only fixed here for the one-leg test modes.
      const fixed = config.mode !== 'bridge' ? { lang, ttsLang } : pin ? { lang } : { fallback: lang };
      return streamTwiml(config, { params: { token, role, num, peer, ...fixed } });
    }
    return relayTwiml(config, { lang, ttsLang, voice, params: { token, role, num, peer } });
  }
  const langOf = (num, dflt) => directory?.get(num) || dflt;
  const refusedTwiml = () => sayTwiml('Sorry, the translator is not available right now. Please try again later.');
  const busy = () => sec.maxActiveCalls > 0 && bridge.activeCalls() >= sec.maxActiveCalls;

  // bridge: dial B, then connect A. Returns false, with nothing sent, if B can't be dialed.
  async function dialB(xml, { aSid, aNum, aLang, aVoice = config.voiceA, bNumber, bLang, bVoice = config.voiceB, pin }) {
    try {
      if (!twilioClient) throw new Error('Twilio credentials are not set');
      const b = await twilioClient.calls.create({
        to: bNumber,
        from: config.twilio.number,
        timeout: config.bRingTimeoutSec,
        twiml: legTwiml({ role: 'B', num: bNumber, lang: bLang, voice: bVoice, peer: aSid }),
        statusCallback: `https://${config.publicHost}/b-status?peer=${encodeURIComponent(aSid)}`,
        statusCallbackEvent: ['completed'],
      });
      bridge.outbound.set(aSid, b.sid);
      log.log(`[voice] ${aSid} called in; dialing B as ${b.sid}`);
      xml(legTwiml({ role: 'A', num: aNum, lang: aLang, voice: aVoice, pin }));
      return true;
    } catch (err) {
      log.error('[dial B]', maskNumbers(err.message)); // Twilio's errors can name the number
      return false;
    }
  }
  const unreachableTwiml = () => sayTwiml('Sorry, we could not reach the other person. Please try again later.');

  // Person A calls the Twilio number.
  app.post('/voice', verify, async (req, res) => {
    const xml = (x) => res.type('xml').send(x);
    const aSid = String(req.body.CallSid || '');
    const aNum = String(req.body.From || '');
    // Every call costs money (and in bridge mode places a second, often international, call), so
    // callers past the limits hear a short line and the call ends before anything is dialed.
    const refused = busy() ? `${sec.maxActiveCalls} calls already in progress` : limiter.admit(aNum);
    if (refused) {
      log.log(`[voice] ${aSid} refused: ${refused}`);
      return xml(refusedTwiml());
    }
    if (ivrOn) {
      inMenu.begin(aSid, aNum);
      return xml(ivr.menuTwiml());
    }
    const aLang = langOf(aNum, config.langA);
    if (config.mode === 'echo') return xml(legTwiml({ num: aNum, lang: aLang, voice: config.voiceA }));
    if (config.mode === 'single') return xml(legTwiml({ num: aNum, lang: aLang, ttsLang: config.langB, voice: config.voiceB }));
    const dialed = await dialB(xml, { aSid, aNum, aLang, bNumber: config.bNumber, bLang: langOf(config.bNumber, config.langB) });
    if (!dialed) xml(unreachableTwiml());
  });

  if (ivrOn) {
    const digitsOf = (n) => String(n || '').replace(/\D/g, '');
    // VOICE_A and VOICE_B are chosen for LANG_A and LANG_B; any other language gets Twilio's default.
    const voiceFor = (lang) => (lang === config.langA ? config.voiceA : lang === config.langB ? config.voiceB : '');
    // A miss on either step asks again; the third one ends the call.
    const miss = (sid, call, again, langs) => {
      if (++call.tries < ivr.MAX_TRIES) return again();
      inMenu.end(sid);
      log.log(`[ivr] ${sid} ended after ${ivr.MAX_TRIES} misses`);
      return ivr.goodbyeTwiml(langs);
    };

    // Step 1: the key A pressed for their language.
    app.post('/ivr/lang', verify, (req, res) => {
      const xml = (x) => res.type('xml').send(x);
      const sid = String(req.body.CallSid || '');
      const call = inMenu.get(sid);
      if (!call || call.lang) return xml(ivr.goodbyeTwiml(['en-US']));
      const lang = ivr.pick(req.body.Digits);
      if (!lang) return xml(miss(sid, call, () => ivr.menuTwiml({ retry: true }), config.ivr.langs));
      Object.assign(call, { lang, tries: 0 });
      directory?.set(call.from, lang); // asked once, remembered like a detected language
      log.log(`[ivr] ${sid} chose ${lang}`);
      xml(ivr.numberTwiml(lang));
    });

    // Step 2: B's number, typed on the keypad and ended with #.
    app.post('/ivr/number', verify, async (req, res) => {
      const xml = (x) => res.type('xml').send(x);
      const aSid = String(req.body.CallSid || '');
      const call = inMenu.get(aSid);
      if (!call?.lang) return xml(ivr.goodbyeTwiml(['en-US']));
      const bNumber = normalizeNumber(req.body.Digits, config.ivr);
      // Not the caller's own number, nor ours: that would loop the call back into this server.
      const own = [call.from, config.twilio.number].map(digitsOf).filter(Boolean);
      const retry = () => xml(miss(aSid, call, () => ivr.numberTwiml(call.lang, { retry: true }), [call.lang]));
      if (!bNumber || own.includes(digitsOf(bNumber))) {
        log.log(`[ivr] ${aSid} typed a number that is not dialed (${maskNumbers(String(req.body.Digits || ''))})`);
        return retry();
      }
      // Calls are only counted once they connect, so several can be in the menu at once.
      if (busy()) {
        inMenu.end(aSid);
        log.log(`[ivr] ${aSid} refused: ${sec.maxActiveCalls} calls already in progress`);
        return xml(refusedTwiml());
      }
      // B's language: remembered from an earlier call, else the other one of LANG_A/LANG_B.
      const other = base(call.lang) === base(config.langB) ? config.langA : config.langB;
      const bLang = langOf(bNumber, other);
      const dialed = await dialB(xml, {
        aSid, aNum: call.from, aLang: call.lang, aVoice: voiceFor(call.lang),
        bNumber, bLang, bVoice: voiceFor(bLang), pin: true,
      });
      if (dialed) inMenu.end(aSid);
      else retry(); // e.g. Twilio says the number doesn't exist
    });
  }

  // B's call ended. If B never answered, tell A and hang up.
  app.post('/b-status', verify, (req, res) => {
    const aSid = String(req.query.peer || '');
    const bSid = String(req.body.CallSid || '');
    const status = req.body.CallStatus;
    log.log(`[b-status] ${bSid} ${status}`);
    // Only act for a B leg this server dialed for that A.
    const ours = bridge.outbound.get(aSid) === bSid;
    if (ours && ['busy', 'no-answer', 'failed', 'canceled'].includes(status)) bridge.noAnswer(aSid);
    res.sendStatus(204);
  });

  const server = http.createServer(app);
  // Only legs started by our TwiML carry a valid one-time token (checked on "setup" / "start"),
  // so strangers cannot use the WebSocket to spend the Groq or Sarvam keys. On top of that the
  // handshake's Twilio signature is checked, and message size and the number of sockets are capped.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE_BYTES });
  wss.on('connection', bridge.attach);
  const wsPath = stream ? '/media' : '/ws';
  const refuse = (socket, status) => { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname !== wsPath) return refuse(socket, '404 Not Found');
    const bad = checkUpgradeSignature(req, config);
    if (bad) { log.error(`[upgrade] refused: ${bad}`); return refuse(socket, '403 Forbidden'); }
    if (sec.maxSockets > 0 && wss.clients.size >= sec.maxSockets) {
      log.error('[upgrade] refused: too many open sockets');
      return refuse(socket, '503 Service Unavailable');
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  return { app, server, wss, bridge, hangup };
}

module.exports = { createApp };

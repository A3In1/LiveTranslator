// HTTP webhooks for Twilio, and the WebSocket the active pipeline uses: /ws for ConversationRelay
// (PIPELINE=relay) or /media for Twilio Media Streams (PIPELINE=stream).
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const twilio = require('twilio');
const { createBridge } = require('./bridge');
const { createStreamBridge } = require('./stream-bridge');
const { relayTwiml, streamTwiml, sayTwiml } = require('./twiml');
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
  function legTwiml({ role, num, lang, ttsLang, voice, peer }) {
    const token = bridge.issueToken();
    if (stream) {
      // The stream pipeline looks the number up itself and can detect an unknown number's language,
      // so the language is only fixed here for the one-leg test modes.
      const fixed = config.mode === 'bridge' ? {} : { lang, ttsLang };
      return streamTwiml(config, { params: { token, role, num, peer, ...fixed } });
    }
    return relayTwiml(config, { lang, ttsLang, voice, params: { token, role, num, peer } });
  }
  const langOf = (num, dflt) => directory?.get(num) || dflt;

  // Person A calls the Twilio number.
  app.post('/voice', verify, async (req, res) => {
    const xml = (x) => res.type('xml').send(x);
    const aSid = String(req.body.CallSid || '');
    const aNum = String(req.body.From || '');
    // Every call costs money (and in bridge mode places a second, often international, call), so
    // callers past the limits hear a short line and the call ends before anything is dialed.
    const busy = sec.maxActiveCalls > 0 && bridge.activeCalls() >= sec.maxActiveCalls;
    const refused = busy ? `${sec.maxActiveCalls} calls already in progress` : limiter.admit(aNum);
    if (refused) {
      log.log(`[voice] ${aSid} refused: ${refused}`);
      return xml(sayTwiml('Sorry, the translator is not available right now. Please try again later.'));
    }
    const aLang = langOf(aNum, config.langA);
    if (config.mode === 'echo') return xml(legTwiml({ num: aNum, lang: aLang, voice: config.voiceA }));
    if (config.mode === 'single') return xml(legTwiml({ num: aNum, lang: aLang, ttsLang: config.langB, voice: config.voiceB }));
    // bridge: dial B, then connect A
    try {
      if (!twilioClient) throw new Error('Twilio credentials are not set');
      const b = await twilioClient.calls.create({
        to: config.bNumber,
        from: config.twilio.number,
        timeout: config.bRingTimeoutSec,
        twiml: legTwiml({ role: 'B', num: config.bNumber, lang: langOf(config.bNumber, config.langB), voice: config.voiceB, peer: aSid }),
        statusCallback: `https://${config.publicHost}/b-status?peer=${encodeURIComponent(aSid)}`,
        statusCallbackEvent: ['completed'],
      });
      bridge.outbound.set(aSid, b.sid);
      log.log(`[voice] ${aSid} called in; dialing B as ${b.sid}`);
      xml(legTwiml({ role: 'A', num: aNum, lang: aLang, voice: config.voiceA }));
    } catch (err) {
      log.error('[dial B]', maskNumbers(err.message)); // Twilio's errors can name the number
      xml(sayTwiml('Sorry, we could not reach the other person. Please try again later.'));
    }
  });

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

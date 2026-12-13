// HTTP webhooks for Twilio, the /ws WebSocket that ConversationRelay connects to (PIPELINE=relay),
// and the /media WebSocket that Twilio Media Streams connect to (PIPELINE=stream).
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const twilio = require('twilio');
const { createBridge } = require('./bridge');
const { createStreamBridge } = require('./stream-bridge');
const { relayTwiml, streamTwiml, sayTwiml } = require('./twiml');

function createApp({ config, twilioClient, translate, latency, log = console, stt, tts, directory, summarizer }) {
  async function hangup(sid) {
    if (!twilioClient || !sid) return;
    // in-progress calls take "completed", ringing ones need "canceled"
    for (const status of ['completed', 'canceled']) {
      try { return await twilioClient.calls(sid).update({ status }); } catch { /* try next */ }
    }
  }

  const stream = config.pipeline === 'stream';
  const relayBridge = createBridge({ config, translate, hangup, latency, log, summarizer });
  const streamBridge = stream
    ? createStreamBridge({ config, translate, stt, tts, hangup, latency, directory, summarizer, log })
    : null;
  const bridge = stream ? streamBridge : relayBridge; // the one that takes calls
  const app = express();
  app.use(express.urlencoded({ extended: false }));

  // Rejects webhooks not signed by Twilio (skipped when no auth token is set, e.g. in the simulator).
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
    const aSid = req.body.CallSid;
    const aNum = req.body.From || '';
    const aLang = langOf(aNum, config.langA);
    const xml = (x) => res.type('xml').send(x);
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
      log.error('[dial B]', err.message);
      xml(sayTwiml('Sorry, we could not reach the other person. Please try again later.'));
    }
  });

  // B's call ended. If B never answered, tell A and hang up.
  app.post('/b-status', verify, (req, res) => {
    const aSid = req.query.peer;
    const status = req.body.CallStatus;
    log.log(`[b-status] ${req.body.CallSid} ${status}`);
    if (['busy', 'no-answer', 'failed', 'canceled'].includes(status)) bridge.noAnswer(aSid);
    res.sendStatus(204);
  });

  const server = http.createServer(app);
  // Only legs started by our TwiML carry a valid one-time token (checked on "setup" / "start"),
  // so strangers cannot use the WebSockets to spend the Groq or Sarvam keys.
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', relayBridge.attach);
  const mediaWss = stream ? new WebSocketServer({ noServer: true }) : null;
  mediaWss?.on('connection', streamBridge.attach);
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://x');
    const target = pathname === '/ws' ? wss : pathname === '/media' ? mediaWss : null;
    if (!target) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
    target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
  });

  return { app, server, wss, mediaWss, bridge, relayBridge, streamBridge, hangup };
}

module.exports = { createApp };

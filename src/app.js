// HTTP webhooks for Twilio plus the /ws WebSocket that ConversationRelay connects to.
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const twilio = require('twilio');
const { createBridge } = require('./bridge');
const { relayTwiml, sayTwiml } = require('./twiml');

function createApp({ config, twilioClient, translate, latency, log = console }) {
  async function hangup(sid) {
    if (!twilioClient || !sid) return;
    // in-progress calls take "completed", ringing ones need "canceled"
    for (const status of ['completed', 'canceled']) {
      try { return await twilioClient.calls(sid).update({ status }); } catch { /* try next */ }
    }
  }

  const bridge = createBridge({ config, translate, hangup, latency, log });
  const app = express();
  app.use(express.urlencoded({ extended: false }));

  // Rejects webhooks not signed by Twilio (skipped when no auth token is set, e.g. in the simulator).
  const verify = twilio.webhook(config.twilio.authToken || 'unset', {
    validate: !!config.twilio.authToken,
    host: config.publicHost,
    protocol: 'https',
  });

  app.get('/health', (req, res) => res.json({ ok: true, mode: config.mode }));

  // Person A calls the Twilio number.
  app.post('/voice', verify, async (req, res) => {
    const aSid = req.body.CallSid;
    const xml = (x) => res.type('xml').send(x);
    if (config.mode === 'echo') {
      return xml(relayTwiml(config, { lang: config.langA, voice: config.voiceA, params: { token: bridge.issueToken() } }));
    }
    if (config.mode === 'single') {
      return xml(relayTwiml(config, {
        lang: config.langA, ttsLang: config.langB, voice: config.voiceB, params: { token: bridge.issueToken() },
      }));
    }
    // bridge: dial B, then connect A
    try {
      if (!twilioClient) throw new Error('Twilio credentials are not set');
      const b = await twilioClient.calls.create({
        to: config.bNumber,
        from: config.twilio.number,
        timeout: config.bRingTimeoutSec,
        twiml: relayTwiml(config, {
          lang: config.langB, voice: config.voiceB, params: { peer: aSid, role: 'B', token: bridge.issueToken() },
        }),
        statusCallback: `https://${config.publicHost}/b-status?peer=${encodeURIComponent(aSid)}`,
        statusCallbackEvent: ['completed'],
      });
      bridge.outbound.set(aSid, b.sid);
      log.log(`[voice] ${aSid} called in; dialing B as ${b.sid}`);
      xml(relayTwiml(config, { lang: config.langA, voice: config.voiceA, params: { role: 'A', token: bridge.issueToken() } }));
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
  // Only legs started by our TwiML carry a valid one-time token (checked on "setup"),
  // so strangers cannot use the WebSocket to spend the Groq key.
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', bridge.attach);

  return { app, server, wss, bridge, hangup };
}

module.exports = { createApp };

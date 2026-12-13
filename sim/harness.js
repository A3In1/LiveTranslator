// Starts the real server in-process with a fake Twilio client, and places fake calls into it.
const { createApp } = require('../src/app');
const { createFakeTwilio } = require('./fake-twilio');
const { FakePhone } = require('./fake-phone');

async function startHarness({ config, translate, latency, log, failDial = false }) {
  const twilioClient = createFakeTwilio({ failDial });
  const cfg = { ...config, twilio: { ...config.twilio, authToken: '' } }; // no signatures locally
  const { server, bridge, wss } = createApp({ config: cfg, twilioClient, translate, latency, log });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  cfg.publicHost = `127.0.0.1:${port}`; // what the TwiML points at
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  async function post(path, form) {
    const res = await fetch(httpBase + path, { method: 'POST', body: new URLSearchParams(form) });
    return { status: res.status, text: await res.text() };
  }

  // Person A dials in. Returns A's phone (connected) and, in bridge mode, B's phone (not yet answered).
  async function callIn(aSid = 'CA_SIM_A') {
    const res = await post('/voice', { CallSid: aSid, From: '+10000000000', To: '+10000000001' });
    const a = res.text.includes('<ConversationRelay') ? new FakePhone('A', aSid, res.text, wsBase) : null;
    const dial = twilioClient.created.at(-1);
    const b = dial && dial.twiml ? new FakePhone('B', dial.sid, dial.twiml, wsBase) : null;
    if (a) await a.connect();
    return { a, b, twiml: res.text, dial };
  }

  async function stop() {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }

  return { server, bridge, twilioClient, post, callIn, stop, port, config: cfg };
}

module.exports = { startHarness };

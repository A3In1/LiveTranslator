// Starts the real server in-process with a fake Twilio client, and places fake calls into it.
const { createApp } = require('../src/app');
const { createFakeTwilio } = require('./fake-twilio');
const { FakePhone } = require('./fake-phone');
const { FakeMediaPhone } = require('./fake-media-phone');

// extra: { stt, tts, directory, summarizer } for the streaming pipeline, or build(twilioClient)
// returning them (so the summary's texts go to the fake Twilio client).
async function startHarness({ config, translate, latency, log, failDial = false, build, ...rest }) {
  const twilioClient = createFakeTwilio({ failDial });
  const extra = { ...rest, ...(build ? build(twilioClient) : {}) };
  translate = extra.translate ?? translate;
  const cfg = { ...config, twilio: { ...config.twilio, authToken: '' } }; // no signatures locally
  const { server, bridge, wss, mediaWss } = createApp({ config: cfg, twilioClient, translate, latency, log, ...extra });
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
  async function callIn(aSid = 'CA_SIM_A', from = '+10000000000') {
    const res = await post('/voice', { CallSid: aSid, From: from, To: '+10000000001' });
    const phone = (name, sid, xml) => {
      const p = xml.includes('<Stream') ? new FakeMediaPhone(name, sid, xml, wsBase)
        : xml.includes('<ConversationRelay') ? new FakePhone(name, sid, xml, wsBase) : null;
      if (p) phones.push(p);
      return p;
    };
    const a = phone('A', aSid, res.text);
    const dial = twilioClient.created.at(-1);
    const b = dial && dial.twiml ? phone('B', dial.sid, dial.twiml) : null;
    if (a) await a.connect();
    return { a, b, twiml: res.text, dial };
  }

  const phones = [];
  async function stop() {
    for (const p of phones) p.destroy?.();
    for (const c of [...wss.clients, ...(mediaWss?.clients ?? [])]) c.terminate();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }

  return { server, bridge, twilioClient, post, callIn, stop, port, config: cfg, base: httpBase, wsBase };
}

module.exports = { startHarness };

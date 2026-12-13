const test = require('node:test');
const assert = require('node:assert');
const twilio = require('twilio');
const { createApp } = require('../src/app');
const { createFakeTwilio } = require('../sim/fake-twilio');
const { parseRelayTwiml } = require('../sim/fake-phone');
const { testConfig, quiet, tagTranslate } = require('./helpers');

async function start(config, opts = {}) {
  const fake = createFakeTwilio(opts);
  const { server, bridge } = createApp({ config, twilioClient: fake, translate: tagTranslate, log: quiet });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, form, headers = {}) => {
    const res = await fetch(base + path, { method: 'POST', body: new URLSearchParams(form), headers });
    return { status: res.status, text: await res.text() };
  };
  const stop = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return { fake, bridge, base, post, stop };
}

test('bridge mode: /voice dials B and connects A, each with its language and a one-time token', async () => {
  const config = testConfig({ bNumber: '+919999999999', twilio: { accountSid: 'AC1', authToken: '', number: '+15550001111' } });
  const s = await start(config);
  try {
    const res = await s.post('/voice', { CallSid: 'CA_A' });
    assert.strictEqual(res.status, 200);
    const a = parseRelayTwiml(res.text);
    assert.strictEqual(a.attrs.url, 'wss://example.ngrok.app/ws');
    assert.strictEqual(a.attrs.transcriptionLanguage, 'hi-IN');
    assert.strictEqual(a.params.role, 'A');
    assert.match(a.params.token, /^[0-9a-f]{32}$/);

    const dial = s.fake.created[0];
    assert.strictEqual(dial.to, '+919999999999');
    assert.strictEqual(dial.from, '+15550001111');
    assert.strictEqual(dial.timeout, 30);
    assert.strictEqual(dial.statusCallback, 'https://example.ngrok.app/b-status?peer=CA_A');
    const b = parseRelayTwiml(dial.twiml);
    assert.strictEqual(b.attrs.transcriptionLanguage, 'en-US');
    assert.strictEqual(b.params.peer, 'CA_A');
    assert.notStrictEqual(b.params.token, a.params.token);
    assert.strictEqual(s.bridge.outbound.get('CA_A'), dial.sid);
  } finally { await s.stop(); }
});

test('bridge mode: if B cannot be dialed, A hears a short apology', async () => {
  const s = await start(testConfig(), { failDial: true });
  try {
    const res = await s.post('/voice', { CallSid: 'CA_A' });
    assert.match(res.text, /<Say>Sorry, we could not reach the other person/);
    assert.match(res.text, /<Hangup\/>/);
  } finally { await s.stop(); }
});

test('echo and single modes answer with one leg and no dialing', async () => {
  for (const mode of ['echo', 'single']) {
    const s = await start(testConfig({ mode }));
    try {
      const res = await s.post('/voice', { CallSid: 'CA_A' });
      const a = parseRelayTwiml(res.text);
      assert.strictEqual(a.attrs.transcriptionLanguage, 'hi-IN');
      assert.strictEqual(a.attrs.ttsLanguage, mode === 'single' ? 'en-US' : 'hi-IN');
      assert.strictEqual(s.fake.created.length, 0);
    } finally { await s.stop(); }
  }
});

test('/b-status tells A when B does not answer', async () => {
  const s = await start(testConfig());
  const seen = [];
  s.bridge.noAnswer = (sid) => seen.push(sid);
  s.bridge.outbound.set('CA_A', 'CA_B');
  s.bridge.outbound.set('CA_A2', 'CA_B2');
  try {
    await s.post('/b-status?peer=CA_A', { CallSid: 'CA_B', CallStatus: 'no-answer' });
    await s.post('/b-status?peer=CA_A2', { CallSid: 'CA_B2', CallStatus: 'completed' });
    // A B leg this server did not dial for that A changes nothing.
    await s.post('/b-status?peer=CA_A2', { CallSid: 'CA_OTHER', CallStatus: 'failed' });
    assert.deepStrictEqual(seen, ['CA_A']);
  } finally { await s.stop(); }
});

test('webhooks must carry a valid Twilio signature when an auth token is set', async () => {
  const authToken = 'test_auth_token';
  const config = testConfig({ mode: 'echo', twilio: { accountSid: 'AC1', authToken, number: '+1555' } });
  const s = await start(config);
  try {
    const params = { CallSid: 'CA_A' };
    assert.strictEqual((await s.post('/voice', params)).status, 400); // no signature
    assert.strictEqual((await s.post('/voice', params, { 'X-Twilio-Signature': 'forged' })).status, 403);
    const sig = twilio.getExpectedTwilioSignature(authToken, 'https://example.ngrok.app/voice', params);
    const ok = await s.post('/voice', params, { 'X-Twilio-Signature': sig });
    assert.strictEqual(ok.status, 200);
    assert.match(ok.text, /<ConversationRelay/);
  } finally { await s.stop(); }
});

test('/health reports the mode', async () => {
  const s = await start(testConfig({ mode: 'single' }));
  try {
    const res = await fetch(`${s.base}/health`);
    assert.deepStrictEqual(await res.json(), { ok: true, mode: 'single' });
  } finally { await s.stop(); }
});

const test = require('node:test');
const assert = require('node:assert');
const { loadConfig, missingForPhone } = require('../src/config');
const { relayTwiml } = require('../src/twiml');

test('defaults and validation', () => {
  const c = loadConfig({});
  assert.strictEqual(c.mode, 'bridge');
  assert.strictEqual(c.groq.model, 'openai/gpt-oss-120b');
  assert.throws(() => loadConfig({ MODE: 'party' }), /MODE must be one of/);
  assert.deepStrictEqual(missingForPhone(loadConfig({ MODE: 'echo' })), ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'PUBLIC_HOST']);
  assert.ok(missingForPhone(loadConfig({})).includes('B_NUMBER'));
  assert.ok(missingForPhone(loadConfig({})).includes('GROQ_API_KEY'));
});

test('TwiML carries languages and parameters, and only the speech settings you set', () => {
  const c = loadConfig({ PUBLIC_HOST: 'h.ngrok.app' });
  const xml = relayTwiml(c, { lang: 'ta-IN', params: { peer: 'CA_A', token: 't1' } });
  assert.match(xml, /url="wss:\/\/h.ngrok.app\/ws"/);
  assert.match(xml, /transcriptionLanguage="ta-IN"/);
  assert.match(xml, /ttsLanguage="ta-IN"/);
  assert.doesNotMatch(xml, /Provider=/);
  assert.match(xml, /<Parameter name="peer" value="CA_A"\/>/);
  const tuned = relayTwiml({ ...c, sttProvider: 'Google', speechModel: 'long' }, { lang: 'hi-IN', ttsLang: 'en-US', voice: 'v1' });
  assert.match(tuned, /transcriptionProvider="Google"/);
  assert.match(tuned, /speechModel="long"/);
  assert.match(tuned, /ttsLanguage="en-US"/);
  assert.match(tuned, /voice="v1"/);
});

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

test('defaults keep cost and privacy safe; bad PIPELINE or WS_SIGNATURE values are refused', () => {
  const c = loadConfig({});
  assert.strictEqual(c.pipeline, 'relay');
  assert.strictEqual(c.summary.sms, false); // SMS pumping risk: off unless switched on
  assert.strictEqual(c.logTranscripts, false); // transcripts hold OTPs and addresses
  assert.strictEqual(c.security.wsSignature, 'check');
  assert.deepStrictEqual(c.security.allowedCallers, []);
  for (const k of ['maxActiveCalls', 'callsPerHour', 'callsPerNumberPerHour', 'maxSockets']) {
    assert.ok(c.security[k] > 0, `${k} must have a limit by default`);
  }
  assert.deepStrictEqual(loadConfig({ ALLOWED_CALLERS: ' +911 , ,+912 ' }).security.allowedCallers, ['+911', '+912']);
  assert.strictEqual(loadConfig({ PIPELINE: 'stream' }).groq.model, 'openai/gpt-oss-20b');
  assert.throws(() => loadConfig({ PIPELINE: 'pigeon' }), /PIPELINE must be one of/);
  assert.throws(() => loadConfig({ WS_SIGNATURE: 'maybe' }), /WS_SIGNATURE must be one of/);
  assert.ok(missingForPhone(loadConfig({ PIPELINE: 'stream' })).includes('SARVAM_API_KEY'));
  assert.ok(!missingForPhone(loadConfig({})).includes('SARVAM_API_KEY'));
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

test('AI notice is on by default, can be turned off, and its text set per language', () => {
  assert.deepStrictEqual(loadConfig({}).aiNotice, { enabled: true, text: {} });
  for (const v of ['off', 'false', '0', 'no', 'OFF']) assert.strictEqual(loadConfig({ AI_NOTICE: v }).aiNotice.enabled, false);
  const c = loadConfig({ AI_NOTICE_TEXT_EN: ' An AI is translating. ', AI_NOTICE_TEXT_JA: 'AIが通訳しています。', AI_NOTICE_TEXT_HI: '' });
  assert.deepStrictEqual(c.aiNotice.text, { en: 'An AI is translating.', ja: 'AIが通訳しています。' });
});

// The keypad menu (IVR=on): A picks a language and types B's number instead of LANG_A/B_NUMBER.
const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../src/app');
const { loadConfig, missingForPhone } = require('../src/config');
const { normalizeNumber } = require('../src/ivr');
const { createFakeTwilio } = require('../sim/fake-twilio');
const { parseRelayTwiml } = require('../sim/fake-phone');
const { parseStreamTwiml } = require('../sim/fake-media-phone');
const { testConfig, quiet, tagTranslate } = require('./helpers');

const ivrConfig = (over = {}) => testConfig({
  bNumber: '',
  twilio: { accountSid: 'AC1', authToken: '', number: '+15550001111' },
  ivr: loadConfig({ IVR: 'on' }).ivr,
  ...over,
});

async function start(config, { directory, ...opts } = {}) {
  const fake = createFakeTwilio(opts);
  const { server, bridge } = createApp({ config, twilioClient: fake, translate: tagTranslate, log: quiet, directory });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, form) => {
    const res = await fetch(base + path, { method: 'POST', body: new URLSearchParams(form) });
    return { status: res.status, text: await res.text() };
  };
  const stop = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return { fake, bridge, post, stop };
}

const A = { CallSid: 'CA_A', From: '+919811111111' };

test('IVR: A picks English, types B\'s number, and the call is bridged in both languages', async () => {
  const s = await start(ivrConfig());
  try {
    const menu = await s.post('/voice', A);
    assert.match(menu.text, /<Gather [^>]*action="https:\/\/example.ngrok.app\/ivr\/lang"/);
    assert.match(menu.text, /numDigits="1"/);
    assert.match(menu.text, /<Say language="hi-IN">हिन्दी के लिए 1 दबाइए।<\/Say>/);
    assert.match(menu.text, /<Say language="en-US">For English, press 2.<\/Say>/);
    assert.strictEqual(s.fake.created.length, 0, 'nothing is dialed before the number is known');

    const ask = await s.post('/ivr/lang', { ...A, Digits: '2' });
    assert.match(ask.text, /<Gather [^>]*action="https:\/\/example.ngrok.app\/ivr\/number"/);
    assert.match(ask.text, /finishOnKey="#"/);
    assert.match(ask.text, /<Say language="en-US">Please type the phone number/);

    const res = await s.post('/ivr/number', { ...A, Digits: '919822222222' });
    const dial = s.fake.created[0];
    assert.strictEqual(dial.to, '+919822222222');
    assert.strictEqual(dial.from, '+15550001111');
    const a = parseRelayTwiml(res.text);
    assert.strictEqual(a.attrs.transcriptionLanguage, 'en-US');
    assert.strictEqual(a.params.role, 'A');
    const b = parseRelayTwiml(dial.twiml);
    assert.strictEqual(b.params.role, 'B');
    assert.strictEqual(b.params.num, '+919822222222');
    // B's language isn't known, so B gets the other language of the LANG_A/LANG_B pair.
    assert.strictEqual(b.attrs.transcriptionLanguage, 'hi-IN');
    assert.strictEqual(s.bridge.outbound.get('CA_A'), dial.sid);
  } finally { await s.stop(); }
});

test('IVR: A\'s choice is remembered, and a known B keeps its own language', async () => {
  const saved = new Map([['+919822222222', 'en-US']]);
  const directory = { get: (n) => saved.get(n) || null, set: (n, l) => saved.set(n, l) };
  const s = await start(ivrConfig(), { directory });
  try {
    await s.post('/voice', A);
    await s.post('/ivr/lang', { ...A, Digits: '2' });
    await s.post('/ivr/number', { ...A, Digits: '9822222222' }); // 10 digits: +91 is added
    assert.strictEqual(saved.get(A.From), 'en-US');
    const dial = s.fake.created[0];
    assert.strictEqual(dial.to, '+919822222222');
    assert.strictEqual(parseRelayTwiml(dial.twiml).attrs.transcriptionLanguage, 'en-US');
  } finally { await s.stop(); }
});

test('IVR: a wrong key or silence repeats the menu, and three misses end the call', async () => {
  const s = await start(ivrConfig());
  try {
    await s.post('/voice', A);
    const again = await s.post('/ivr/lang', { ...A, Digits: '9' });
    assert.match(again.text, /Sorry, that is not one of the choices/);
    assert.match(again.text, /<Gather /);
    await s.post('/ivr/lang', A); // no key pressed
    const bye = await s.post('/ivr/lang', { ...A, Digits: '' });
    assert.match(bye.text, /<Hangup\/>/);
    assert.doesNotMatch(bye.text, /<Gather /);
    // The call is forgotten: a late keypress does nothing.
    assert.match((await s.post('/ivr/lang', { ...A, Digits: '1' })).text, /<Hangup\/>/);
  } finally { await s.stop(); }
});

test('IVR: numbers outside IVR_DIAL_PREFIXES, or A\'s own and the Twilio number, are not dialed', async () => {
  const s = await start(ivrConfig());
  try {
    await s.post('/voice', A);
    await s.post('/ivr/lang', { ...A, Digits: '1' });
    for (const Digits of ['14155550100', '919811111111', '15550001111', '123']) {
      const res = await s.post('/ivr/number', { ...A, Digits });
      if (!/<Hangup\/>/.test(res.text)) assert.match(res.text, /इस नंबर पर कॉल नहीं हो सकती/);
    }
    assert.strictEqual(s.fake.created.length, 0);
  } finally { await s.stop(); }
});

test('IVR: steps for a call that did not come in through /voice are refused', async () => {
  const s = await start(ivrConfig());
  try {
    const res = await s.post('/ivr/number', { CallSid: 'CA_X', From: '+919811111111', Digits: '919822222222' });
    assert.match(res.text, /<Hangup\/>/);
    assert.strictEqual(s.fake.created.length, 0);
  } finally { await s.stop(); }
});

test('IVR: the call caps and ALLOWED_CALLERS still apply', async () => {
  const sec = { ...testConfig().security, allowedCallers: ['+919811111111'] };
  const s = await start(ivrConfig({ security: sec }));
  try {
    assert.match((await s.post('/voice', { CallSid: 'CA_Z', From: '+919800000000' })).text, /not available right now/);
    // Busy is checked again just before dialing: calls can pile up while people type.
    await s.post('/voice', A);
    await s.post('/ivr/lang', { ...A, Digits: '1' });
    s.bridge.activeCalls = () => sec.maxActiveCalls;
    const res = await s.post('/ivr/number', { ...A, Digits: '919822222222' });
    assert.match(res.text, /not available right now/);
    assert.strictEqual(s.fake.created.length, 0);
  } finally { await s.stop(); }
});

test('IVR: the stream pipeline gets A\'s chosen language too', async () => {
  const s = await start(ivrConfig({ pipeline: 'stream' }));
  try {
    await s.post('/voice', A);
    await s.post('/ivr/lang', { ...A, Digits: '2' });
    const res = await s.post('/ivr/number', { ...A, Digits: '919822222222' });
    assert.strictEqual(parseStreamTwiml(res.text).params.lang, 'en-US');
    const b = parseStreamTwiml(s.fake.created[0].twiml).params;
    assert.strictEqual(b.num, '+919822222222');
    // B's language is still detected, but until then B is spoken to in the other language.
    assert.strictEqual(b.lang, undefined);
    assert.strictEqual(b.fallback, 'hi-IN');
  } finally { await s.stop(); }
});

test('stream pipeline: a B leg\'s fallback language is used until its language is known', () => {
  const { createStreamBridge } = require('../src/stream-bridge');
  const { createMockStt } = require('../src/stt/mock');
  const { createMockTts } = require('../src/tts/mock');
  const { fakeWs } = require('./helpers');
  for (const [detect, lang] of [[true, null], [false, 'hi-IN']]) {
    const config = testConfig({ pipeline: 'stream', aiNotice: { enabled: false, text: {} } });
    config.stream = { ...config.stream, detect };
    const bridge = createStreamBridge({ config, translate: tagTranslate, stt: createMockStt(), tts: createMockTts(), log: quiet });
    const ws = fakeWs();
    bridge.attach(ws);
    ws.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA_B', streamSid: 'MZ1', customParameters: { token: bridge.issueToken(), role: 'B', fallback: 'hi-IN' } } }));
    const leg = bridge.sessions.get('CA_B');
    assert.strictEqual(leg.lang, lang);
    assert.strictEqual(leg.listenLang, 'hi-IN');
  }
});

test('IVR: each leg gets the voice set for its language, not for its role', async () => {
  const s = await start(ivrConfig({ voiceA: 'HindiVoice', voiceB: 'EnglishVoice' }));
  try {
    await s.post('/voice', A);
    await s.post('/ivr/lang', { ...A, Digits: '2' });
    const res = await s.post('/ivr/number', { ...A, Digits: '919822222222' });
    assert.strictEqual(parseRelayTwiml(res.text).attrs.voice, 'EnglishVoice');
    assert.strictEqual(parseRelayTwiml(s.fake.created[0].twiml).attrs.voice, 'HindiVoice');
  } finally { await s.stop(); }
});

test('IVR: a number Twilio refuses to dial asks for the number again', async () => {
  const s = await start(ivrConfig(), { failDial: true });
  try {
    await s.post('/voice', A);
    await s.post('/ivr/lang', { ...A, Digits: '2' });
    const res = await s.post('/ivr/number', { ...A, Digits: '919822222222' });
    assert.match(res.text, /Sorry, that number cannot be called/);
    assert.match(res.text, /<Gather /);
  } finally { await s.stop(); }
});

test('IVR config: off by default; with it on, B_NUMBER is not needed', () => {
  assert.strictEqual(loadConfig({}).ivr.enabled, false);
  const cfg = loadConfig({ IVR: 'on', IVR_LANGS: 'hi-IN, kn-IN', IVR_DIAL_PREFIXES: '+91,+44' });
  assert.deepStrictEqual(cfg.ivr.langs, ['hi-IN', 'kn-IN']);
  assert.deepStrictEqual(cfg.ivr.dialPrefixes, ['+91', '+44']);
  // A prefix with no digits would allow every number, so it is dropped; repeated languages too.
  assert.deepStrictEqual(loadConfig({ IVR_DIAL_PREFIXES: '+, 0044 ,*' }).ivr.dialPrefixes, ['+44']);
  assert.deepStrictEqual(loadConfig({ IVR_LANGS: 'hi-IN,en-US,hi-IN' }).ivr.langs, ['hi-IN', 'en-US']);
  assert.deepStrictEqual(loadConfig({ IVR: 'on' }).ivr.langs, ['hi-IN', 'en-US']);
  const env = { TWILIO_ACCOUNT_SID: 'a', TWILIO_AUTH_TOKEN: 't', PUBLIC_HOST: 'h', GROQ_API_KEY: 'g', TWILIO_NUMBER: '+1' };
  assert.deepStrictEqual(missingForPhone(loadConfig(env)), ['B_NUMBER']);
  assert.deepStrictEqual(missingForPhone(loadConfig({ ...env, IVR: 'on' })), []);
});

test('normalizeNumber: country code, 00 prefix and 10-digit local numbers', () => {
  const ivr = loadConfig({ IVR: 'on' }).ivr;
  assert.strictEqual(normalizeNumber('919822222222', ivr), '+919822222222');
  assert.strictEqual(normalizeNumber('00919822222222', ivr), '+919822222222');
  assert.strictEqual(normalizeNumber('9822222222', ivr), '+919822222222');
  assert.strictEqual(normalizeNumber('09822222222', ivr), '+919822222222');
  assert.strictEqual(normalizeNumber('14155550100', ivr), null); // not an allowed prefix
  assert.strictEqual(normalizeNumber('91982', ivr), null); // too short
  assert.strictEqual(normalizeNumber('98*22', ivr), null);
});

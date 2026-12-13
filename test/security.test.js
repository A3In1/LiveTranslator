// Tests for the fixes from the security audit (see SECURITY.md).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const twilio = require('twilio');
const { createApp } = require('../src/app');
const { createProviders } = require('../src/providers');
const { createFakeTwilio } = require('../sim/fake-twilio');
const { createTokenStore } = require('../src/tokens');
const { createCallLimiter, checkUpgradeSignature } = require('../src/security');
const { createDirectory } = require('../src/directory');
const { maskNumbers, parseMessage } = require('../src/util');
const { testConfig, quiet, tagTranslate, setupBridge, wait } = require('./helpers');

async function start(config, { log = quiet } = {}) {
  const fake = createFakeTwilio();
  const extra = config.pipeline === 'stream' ? createProviders(config, { allowMocks: true, log }) : {};
  const { server, bridge } = createApp({ config, twilioClient: fake, translate: tagTranslate, log, ...extra });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const post = async (p, form) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', body: new URLSearchParams(form) });
    return { status: res.status, text: await res.text() };
  };
  const stop = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return { server, bridge, port, post, stop, fake };
}

// Opens a WebSocket and resolves with 'open' or the HTTP status it was refused with.
function connect(port, p, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`, { headers });
    ws.on('open', () => resolve({ ws, status: 'open' }));
    ws.on('unexpected-response', (req, res) => { resolve({ status: res.statusCode }); ws.terminate(); });
    ws.on('error', () => {});
  });
}
const closedWith = (ws) => new Promise((r) => ws.on('close', (code) => r(code)));

const streamConfig = (over = {}) => testConfig({ pipeline: 'stream', mode: 'single', directoryFile: '', summary: { enabled: false, sms: false, file: '' }, ...over });

for (const [name, config, wsPath] of [['relay', () => testConfig({ mode: 'single' }), '/ws'], ['stream', () => streamConfig(), '/media']]) {
  test(`${name}: messages that are not JSON objects cannot crash the server`, async () => {
    const s = await start(config());
    try {
      const { ws } = await connect(s.port, wsPath);
      for (const m of ['null', '42', '"text"', '[]', '{']) ws.send(m);
      await wait(100);
      assert.strictEqual(ws.readyState, WebSocket.OPEN); // ignored; nothing threw
      // A setup / start with broken fields is refused, and the server carries on.
      ws.send(JSON.stringify({ type: 'setup', event: 'start', start: null, callSid: 7, customParameters: null }));
      assert.strictEqual(await closedWith(ws), 1008);
      assert.strictEqual((await fetch(`http://127.0.0.1:${s.port}/health`)).status, 200);
    } finally { await s.stop(); }
  });

  test(`${name}: a socket that never identifies itself is closed`, async () => {
    const cfg = config();
    const s = await start({ ...cfg, security: { ...cfg.security, setupTimeoutMs: 100 } });
    try {
      const { ws } = await connect(s.port, wsPath);
      assert.strictEqual(await closedWith(ws), 1008);
    } finally { await s.stop(); }
  });

  test(`${name}: oversized messages close the socket`, async () => {
    const s = await start(config());
    try {
      const { ws } = await connect(s.port, wsPath);
      ws.send('x'.repeat(200 * 1024));
      assert.strictEqual(await closedWith(ws), 1009); // "message too big"
    } finally { await s.stop(); }
  });
}

test('only the active pipeline has a WebSocket', async () => {
  const relay = await start(testConfig());
  const stream = await start(streamConfig());
  try {
    assert.strictEqual((await connect(relay.port, '/media')).status, 404);
    assert.strictEqual((await connect(stream.port, '/ws')).status, 404);
  } finally { await relay.stop(); await stream.stop(); }
});

test('WebSocket handshakes: a wrong Twilio signature is refused; WS_SIGNATURE=require refuses a missing one', async () => {
  const authToken = 'test_auth_token';
  const base = testConfig({ twilio: { accountSid: 'AC1', authToken, number: '+1555' } });
  const s = await start(base);
  try {
    const good = twilio.getExpectedTwilioSignature(authToken, 'wss://example.ngrok.app/ws', {});
    assert.strictEqual((await connect(s.port, '/ws', { 'X-Twilio-Signature': 'forged' })).status, 403);
    const ok = await connect(s.port, '/ws', { 'X-Twilio-Signature': good });
    assert.strictEqual(ok.status, 'open');
    ok.ws.terminate();
    const none = await connect(s.port, '/ws'); // check mode: the one-time token still guards it
    assert.strictEqual(none.status, 'open');
    none.ws.terminate();
  } finally { await s.stop(); }

  const req = (headers) => ({ url: '/ws', headers });
  const strict = { ...base, security: { ...base.security, wsSignature: 'require' } };
  assert.strictEqual(checkUpgradeSignature(req({}), strict), 'missing signature');
  const httpsSig = twilio.getExpectedTwilioSignature(authToken, 'https://example.ngrok.app/ws', {});
  assert.strictEqual(checkUpgradeSignature(req({ 'x-twilio-signature': httpsSig }), strict), null);
  assert.strictEqual(checkUpgradeSignature(req({}), { ...base, security: { wsSignature: 'off' } }), null);
});

test('too many open sockets: new handshakes are refused', async () => {
  const cfg = testConfig();
  const s = await start({ ...cfg, security: { ...cfg.security, maxSockets: 1 } });
  try {
    const first = await connect(s.port, '/ws');
    assert.strictEqual(first.status, 'open');
    assert.strictEqual((await connect(s.port, '/ws')).status, 503);
    first.ws.terminate();
  } finally { await s.stop(); }
});

test('/voice: callers past the hourly limits, or not on ALLOWED_CALLERS, hear a short line and nothing is dialed', async () => {
  const cfg = testConfig({ bNumber: '+919999999999' });
  const s = await start({ ...cfg, security: { ...cfg.security, callsPerNumberPerHour: 2, callsPerHour: 3 } });
  try {
    const call = (sid, From) => s.post('/voice', { CallSid: sid, From });
    assert.match((await call('CA1', '+911')).text, /ConversationRelay/);
    assert.match((await call('CA2', '+911')).text, /ConversationRelay/);
    assert.match((await call('CA3', '+911')).text, /not available right now/); // this number's limit
    assert.match((await call('CA4', '+912')).text, /ConversationRelay/);
    assert.match((await call('CA5', '+913')).text, /not available right now/); // everyone's limit
    assert.strictEqual(s.fake.created.length, 3);
  } finally { await s.stop(); }

  const lim = createCallLimiter({ allowedCallers: ['+91 99000 00001'] });
  assert.strictEqual(lim.admit('+919900000001'), null);
  assert.match(lim.admit('+919900000002'), /not in ALLOWED_CALLERS/);
  let t = 0;
  const hourly = createCallLimiter({ callsPerNumberPerHour: 1, now: () => t });
  assert.strictEqual(hourly.admit('+1'), null);
  assert.ok(hourly.admit('+1'));
  t = 60 * 60 * 1000 + 1; // an hour later
  assert.strictEqual(hourly.admit('+1'), null);
});

test('/voice: no new call while MAX_ACTIVE_CALLS are in progress', async () => {
  const cfg = testConfig({ mode: 'single' });
  const s = await start({ ...cfg, security: { ...cfg.security, maxActiveCalls: 1 } });
  try {
    s.bridge.sessions.set('CA_BUSY', { role: 'A' });
    assert.match((await s.post('/voice', { CallSid: 'CA1', From: '+911' })).text, /not available right now/);
    s.bridge.sessions.delete('CA_BUSY');
    assert.match((await s.post('/voice', { CallSid: 'CA2', From: '+911' })).text, /ConversationRelay/);
  } finally { await s.stop(); }
});

test('one-time tokens: one call per token, they expire, and their number is capped', () => {
  const store = createTokenStore({ ttlMs: 50, max: 3 });
  const t = store.issue();
  assert.ok(store.check(t, 'CA1'));
  assert.ok(store.check(t, 'CA1')); // the same call reconnecting
  assert.ok(!store.check(t, 'CA2'));
  assert.ok(!store.check({ toString: () => t }, 'CA1'));
  assert.ok(!store.check(t, undefined));
  for (let i = 0; i < 10; i++) store.issue();
  assert.ok(store.size <= 3);
  const late = createTokenStore({ ttlMs: -1 }).issue();
  assert.ok(!createTokenStore().check(late, 'CA1'));
});

test('relay: a second setup on the same socket cannot switch it to another call', () => {
  const t = setupBridge({ config: testConfig({ mode: 'single' }), translate: tagTranslate });
  const ws = t.leg('CA_1');
  ws.emit('message', JSON.stringify({ type: 'setup', callSid: 'CA_2', customParameters: { token: t.bridge.issueToken() } }));
  assert.deepStrictEqual([...t.bridge.sessions.keys()], ['CA_1']);
});

test('transcripts are not printed unless LOG_TRANSCRIPTS is on', async () => {
  for (const logTranscripts of [false, true]) {
    const lines = [];
    const log = { log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
    const { createBridge } = require('../src/bridge');
    const bridge = createBridge({ config: testConfig({ mode: 'echo', logTranscripts }), translate: tagTranslate, log });
    const { fakeWs } = require('./helpers');
    const ws = fakeWs();
    bridge.attach(ws);
    ws.emit('message', JSON.stringify({ type: 'setup', callSid: 'CA1', customParameters: { token: bridge.issueToken() } }));
    ws.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: 'OTP 4821 flat 1204', last: true }));
    assert.strictEqual(lines.some((l) => l.includes('4821')), logTranscripts, lines.join('\n'));
  }
});

test('directory: the file holds keyed hashes, not phone numbers; old files are converted; unused entries expire', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dir-'));
  const file = path.join(dir, 'directory.json');
  const d = createDirectory({ file, key: 'secret' });
  d.set('+91 99000 00002', 'kn-IN');
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('9900000002') && !raw.includes('99000'), raw);
  assert.strictEqual(createDirectory({ file, key: 'secret' }).get('+919900000002'), 'kn-IN');
  assert.strictEqual(createDirectory({ file, key: 'other' }).get('+919900000002'), null); // useless without the key
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);

  const old = path.join(dir, 'old.json');
  fs.writeFileSync(old, JSON.stringify({ '+919900000003': { lang: 'hi-IN', updated: new Date().toISOString() } }));
  assert.strictEqual(createDirectory({ file: old, key: 'secret' }).get('+919900000003'), 'hi-IN');
  assert.ok(!fs.readFileSync(old, 'utf8').includes('9900000003'));

  let t = Date.parse('2026-01-01T00:00:00Z');
  const exp = createDirectory({ file: path.join(dir, 'exp.json'), key: 'k', days: 30, now: () => t });
  exp.set('+911', 'hi-IN');
  t += 31 * 24 * 60 * 60 * 1000;
  assert.strictEqual(exp.get('+911'), null);
  assert.strictEqual(exp.size(), 0);
});

test('phone numbers are masked in log text', () => {
  assert.strictEqual(maskNumbers('The number +919900000001 is unverified'), 'The number +91••••••••01 is unverified');
  assert.strictEqual(maskNumbers('flat 1204, 10:30'), 'flat 1204, 10:30');
  assert.strictEqual(parseMessage('null'), null);
  assert.deepStrictEqual(parseMessage('{"a":1}'), { a: 1 });
});

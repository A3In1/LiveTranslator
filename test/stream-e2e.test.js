// The streaming pipeline end to end over real sockets: Twilio webhook → <Connect><Stream> TwiML →
// two fake phones streaming mu-law audio → recognizer → clauses → translator → voice → phones.
// Stand-ins for Sarvam and Groq, so no keys are needed.
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { loadConfig } = require('../src/config');
const { createProviders } = require('../src/providers');
const { startHarness } = require('../sim/harness');
const { synthesize } = require('../sim/clips');
const { parseStreamTwiml } = require('../sim/fake-media-phone');
const { quiet, wait } = require('./helpers');

function streamConfig(over = {}) {
  const env = { PUBLIC_HOST: 'example.ngrok.app', LATENCY_LOG: '', PIPELINE: 'stream', MODE: 'bridge', LANG_A: 'hi-IN', LANG_B: 'kn-IN',
    B_NUMBER: '+919900000002', DIRECTORY_FILE: '', SUMMARY_LOG: '', ...over.env };
  return { ...loadConfig(env), goodbyeMs: 0, ...over.config };
}

async function startStream({ config = streamConfig(), seed = {} } = {}) {
  const records = [];
  let providers;
  const h = await startHarness({
    config, log: quiet, latency: { record: (e) => records.push(e) },
    build: (twilioClient) => {
      providers = createProviders(config, {
        allowMocks: true, forceMock: true, twilioClient, log: quiet,
        mockOpts: { translateDelayMs: 2, tts: { firstAudioMs: 20, msPerChar: 30 }, stt: { finalDelayMs: 20 } },
      });
      for (const [num, lang] of Object.entries(seed)) providers.directory.set(num, lang);
      return providers;
    },
  });
  const said = [];
  h.bridge.events.on('say', (e) => said.push(e));
  return { h, providers, records, said };
}

async function speak(ctx, phone, text) {
  const clip = synthesize(text);
  ctx.providers.stt.expect(phone.callSid, text, { speechMs: clip.speechMs });
  await phone.say(clip.audio);
}

const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await wait(20); } };

test('stream: /voice answers with Media Streams TwiML and a one-time token', async () => {
  const ctx = await startStream();
  try {
    const res = await fetch(`${ctx.h.base}/voice`, { method: 'POST', body: new URLSearchParams({ CallSid: 'CA_T', From: '+919900000001' }) });
    const t = parseStreamTwiml(await res.text());
    assert.ok(t.url.startsWith('wss://') && t.url.endsWith('/media'), t.url);
    assert.strictEqual(t.params.role, 'A');
    assert.strictEqual(t.params.num, '+919900000001');
    assert.match(t.params.token, /^[0-9a-f]{32}$/);
    const health = await (await fetch(`${ctx.h.base}/health`)).json();
    assert.strictEqual(health.pipeline, 'stream');
  } finally { await ctx.h.stop(); }
});

test('stream: a media stream without a valid token is refused', async () => {
  const ctx = await startStream();
  try {
    const ws = new WebSocket(ctx.h.wsBase + '/media');
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ event: 'start', start: { streamSid: 'MZ1', callSid: 'CA_X', customParameters: { token: 'nope' } } }));
    const code = await new Promise((r) => ws.on('close', (c) => r(c)));
    assert.strictEqual(code, 1008);
  } finally { await ctx.h.stop(); }
});

test('stream: a Hindi ⇄ Kannada call with numbers, language detection, barge-in, hang-up and summary', async () => {
  const ctx = await startStream({ seed: { '+919900000001': 'hi-IN' } });
  const { h, said, records } = ctx;
  try {
    const { a, b } = await h.callIn('CA_A', '+919900000001');
    await until(() => said.some((s) => s.role === 'A' && s.kind === 'waitForPeer'));
    const notice = said.find((s) => s.role === 'A' && s.kind === 'aiNotice');
    assert.ok(notice.fixed, 'the AI notice plays in full');
    await b.connect();
    await until(() => said.some((s) => s.role === 'B' && s.kind === 'onCall'));
    // B's language isn't known yet, so B's notices are in the call's default for B
    await Promise.all([a.waitQuiet(300), b.waitQuiet(300)]);

    // A speaks Hindi: translated to Kannada clause by clause
    await speak(ctx, a, 'नमस्ते, मैं आपका डिलीवरी पार्टनर हूँ और मैं गेट पर खड़ा हूँ, कौन सा टावर है?');
    await until(() => records.length === 1);
    const toB = said.filter((s) => s.role === 'B' && s.kind === 'turn').map((s) => s.text);
    assert.ok(toB.length >= 2, `more than one clause: ${JSON.stringify(toB)}`);
    assert.ok(toB.every((t) => t.startsWith('[hi-IN→kn-IN]')));
    assert.ok(records[0].firstClauseBeforeEndMs > 0, 'the first clause went to the translator before A finished');
    assert.strictEqual(records[0].pipeline, 'stream');

    // B answers in Kannada with a flat number and an OTP: B's language is learned and remembered
    await b.waitQuiet(300);
    await speak(ctx, b, 'ಸರಿ, ಫ್ಲಾಟ್ 1204, ಒಟಿಪಿ 4821.');
    await until(() => records.length === 2);
    assert.strictEqual(ctx.providers.directory.get('+919900000002'), 'kn-IN');
    const toA = said.filter((s) => s.role === 'A' && s.kind === 'turn').map((s) => s.text).join(' ');
    assert.match(toA, /एक दो शून्य चार/, `flat number spelled digit by digit in Hindi: ${toA}`);
    assert.match(toA, /चार आठ दो एक/);

    // A talks over a long translation playing to A: A's playback is cleared
    await a.waitQuiet(300);
    const long = 'ಸರಿ, ನಾನು ಕೆಳಗೆ ಬರುತ್ತೇನೆ, ಆದರೆ ಗೇಟ್ ಎರಡರಲ್ಲಿ ಕಾಯಿರಿ, ನಮ್ಮ ಕಟ್ಟಡದ ಗಾರ್ಡ್ ತುಂಬಾ ಕಟ್ಟುನಿಟ್ಟು, ಅವರಿಗೆ ನಿಮ್ಮ ಹೆಸರು ಹೇಳಿ';
    const started = new Promise((r) => a.once('audioStart', r));
    const bTalking = speak(ctx, b, long); // A starts hearing it while B is still talking
    await started;
    await wait(150);
    await speak(ctx, a, 'एक मिनट, एक मिनट रुकिए');
    await bTalking;
    await until(() => a.clears >= 1);
    await until(() => records.some((r) => r.outcome === 'interrupted'));

    // B hangs up: A hears the goodbye and is hung up; each gets a summary in their language (SMS off)
    await until(() => records.length >= 4);
    b.hangUp();
    await until(() => h.twilioClient.updates.some((u) => u.sid === 'CA_A'));
    await until(() => said.some((s) => s.kind === 'peerLeft'));
    assert.strictEqual(h.twilioClient.sent.length, 0, 'no texts unless SMS_SUMMARY is on');
  } finally { await h.stop(); }
});

test('stream: summary texts go out when SMS_SUMMARY is on', async () => {
  const ctx = await startStream({ config: streamConfig({ env: { SMS_SUMMARY: 'on' } }), seed: { '+919900000001': 'hi-IN', '+919900000002': 'kn-IN' } });
  const { h } = ctx;
  try {
    const { a, b } = await h.callIn('CA_A2', '+919900000001');
    await b.connect();
    await Promise.all([a.waitQuiet(300), b.waitQuiet(300)]);
    await speak(ctx, b, 'ಒಟಿಪಿ 4821, ಫ್ಲಾಟ್ 1204.');
    await until(() => ctx.records.length === 1);
    await a.waitQuiet(200);
    a.hangUp();
    await until(() => h.twilioClient.sent.length === 2);
    const bodies = h.twilioClient.sent.map((m) => m.body);
    assert.ok(bodies.every((t) => t.includes('4821') && t.includes('1204')), bodies.join(' | '));
    assert.deepStrictEqual(h.twilioClient.sent.map((m) => m.to).sort(), ['+919900000001', '+919900000002']);
  } finally { await h.stop(); }
});

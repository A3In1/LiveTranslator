// Cost tracking: what each call used (minutes per leg, LLM tokens, Sarvam seconds and characters),
// one line per call in logs/costs.jsonl, priced from rates in cost-rates.json by `npm run cost-report`.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadConfig } = require('../src/config');
const { createProviders } = require('../src/providers');
const { createGroqTranslator, createMockTranslator } = require('../src/translator');
const { createGroqCompleter } = require('../src/summary');
const { createCostLog, priceCall, summarizeCosts, loadRates } = require('../src/costs');
const { startHarness } = require('../sim/harness');
const { synthesize } = require('../sim/clips');
const { testConfig, quiet, wait } = require('./helpers');

const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await wait(20); } };
const drain = async (gen) => { let s = ''; for await (const t of gen) s += t; return s; };

const RATES = {
  inrPerUsd: 100,
  twilio: { inboundUsdPerMin: 0.01, outboundUsdPerMin: 0.1, relayUsdPerMin: 0.07, streamUsdPerMin: 0.004 },
  groq: { 'openai/gpt-oss-20b': { inputUsdPerM: 0.1, outputUsdPerM: 0.5 } },
  sarvam: { sttInrPerHour: 36, ttsInrPer10kChars: 30 },
};

// --- tracer bullet: a real streaming call, end to end, leaves one cost line ---

test('costs: a streaming call writes one line with leg seconds, tokens, Sarvam seconds and characters', async () => {
  const env = { PUBLIC_HOST: 'example.ngrok.app', LATENCY_LOG: '', PIPELINE: 'stream', MODE: 'bridge', LANG_A: 'hi-IN', LANG_B: 'kn-IN',
    B_NUMBER: '+919900000002', DIRECTORY_FILE: '', SUMMARY_LOG: '' };
  const config = { ...loadConfig(env), goodbyeMs: 0 };
  const costs = [];
  const turns = [];
  let providers;
  const h = await startHarness({
    config, log: quiet, latency: { record: (e) => turns.push(e) }, costs: { record: (e) => costs.push(e) },
    build: (twilioClient) => {
      providers = createProviders(config, {
        allowMocks: true, forceMock: true, twilioClient, log: quiet,
        mockOpts: { translateDelayMs: 2, tts: { firstAudioMs: 20, msPerChar: 30 }, stt: { finalDelayMs: 20 } },
      });
      providers.directory.set('+919900000001', 'hi-IN');
      providers.directory.set('+919900000002', 'kn-IN');
      return providers;
    },
  });
  try {
    const { a, b } = await h.callIn('CA_COST', '+919900000001');
    await b.connect();
    await Promise.all([a.waitQuiet(300), b.waitQuiet(300)]);
    const text = 'नमस्ते, मैं गेट पर हूँ, फ्लैट 1204 कौन सा टावर है?';
    const clip = synthesize(text);
    providers.stt.expect('CA_COST', text, { speechMs: clip.speechMs });
    await a.say(clip.audio);
    await until(() => turns.length === 1);
    await b.waitQuiet(200);
    a.hangUp();
    await wait(50);
    assert.strictEqual(costs.length, 0, 'not written while B is still on the call');
    b.hangUp();
    await until(() => costs.length === 1);

    const rec = costs[0];
    assert.strictEqual(rec.pipeline, 'stream');
    assert.strictEqual(rec.mode, 'bridge');
    assert.strictEqual(rec.model, 'openai/gpt-oss-20b');
    assert.deepStrictEqual(rec.legs.map((l) => l.role), ['A', 'B']);
    assert.ok(rec.legs.every((l) => l.seconds > 0), JSON.stringify(rec.legs));
    assert.ok(!JSON.stringify(rec).includes('99000'), 'no phone numbers in the cost log');
    assert.ok(rec.llm.requests >= 2, 'clauses and the after-call summaries');
    assert.ok(rec.llm.promptTokens > 0 && rec.llm.completionTokens > 0);
    assert.ok(rec.stt.seconds >= clip.speechMs / 1000, `all of A's audio went to the recognizer: ${rec.stt.seconds}`);
    assert.ok(rec.tts.chars > 0 && rec.tts.seconds > 0);

    const p = priceCall(rec, RATES);
    assert.deepStrictEqual(p.missing, []);
    assert.ok(p.usd.total > 0);
  } finally { await h.stop(); }
});

test('costs: a relay call records both legs and tokens, and no Sarvam use', async () => {
  const costs = [];
  const h = await startHarness({
    config: testConfig(), translate: createMockTranslator({ delayMs: 1 }), log: quiet,
    latency: { record: () => {} }, costs: { record: (e) => costs.push(e) },
  });
  try {
    const { a, b } = await h.callIn('CA_RCOST');
    await b.connect();
    await Promise.all([a.waitHeard(3), b.waitHeard(2)]);
    a.say('नमस्ते');
    await b.waitHeard(3);
    b.hangUp();
    await wait(20);
    a.hangUp();
    await until(() => costs.length === 1);
    const rec = costs[0];
    assert.strictEqual(rec.pipeline, 'relay');
    assert.deepStrictEqual(rec.legs.map((l) => l.role), ['A', 'B']);
    assert.ok(rec.llm.requests >= 1 && rec.llm.completionTokens > 0);
    assert.deepStrictEqual(rec.stt, { seconds: 0 });
    assert.deepStrictEqual(rec.tts, { chars: 0, seconds: 0 });
  } finally { await h.stop(); }
});

// --- token usage from Groq ---

function fakeGroqStream(chunks) {
  return { chat: { completions: { create: async () => (async function* () { yield* chunks; })() } } };
}

test('costs: the Groq translator reports the usage from the last streamed chunk', async () => {
  const client = fakeGroqStream([
    { choices: [{ delta: { content: 'Hello' } }] },
    { choices: [{ delta: {} }], x_groq: { usage: { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129 } } },
  ]);
  const seen = [];
  const out = await drain(createGroqTranslator({ model: 'm', client })('नमस्ते', 'hi-IN', 'en-US', [], undefined, { onUsage: (u) => seen.push(u) }));
  assert.strictEqual(out, 'Hello');
  assert.deepStrictEqual(seen, [{ promptTokens: 120, completionTokens: 9 }]);
});

test('costs: a translation cut off before its usage arrives is still counted as a request', async () => {
  const client = fakeGroqStream([{ choices: [{ delta: { content: 'Hel' } }] }]);
  const seen = [];
  await drain(createGroqTranslator({ model: 'm', client })('x', 'hi-IN', 'en-US', [], undefined, { onUsage: (u) => seen.push(u) }));
  assert.deepStrictEqual(seen, [null]);
});

test('costs: the summary completer reports usage', async () => {
  const client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 300, completion_tokens: 20 } }) } } };
  const seen = [];
  assert.strictEqual(await createGroqCompleter({ model: 'm', client })([], undefined, { onUsage: (u) => seen.push(u) }), 'ok');
  assert.deepStrictEqual(seen, [{ promptTokens: 300, completionTokens: 20 }]);
});

// --- pricing ---

const sample = (over = {}) => ({
  ts: '2026-12-13T10:00:00.000Z', call: 'conv-1', pipeline: 'stream', mode: 'bridge', model: 'openai/gpt-oss-20b',
  legs: [{ role: 'A', seconds: 61 }, { role: 'B', seconds: 59 }],
  llm: { requests: 10, missing: 0, promptTokens: 1_000_000, completionTokens: 100_000 },
  stt: { seconds: 3600 }, tts: { chars: 10_000, seconds: 300 },
  ...over,
});

test('costs: a call is priced per started minute per leg, per token, per Sarvam hour and per 10K characters', () => {
  const p = priceCall(sample(), RATES);
  // A: 2 min × (0.01 + 0.004); B: 1 min × (0.1 + 0.004)
  assert.strictEqual(p.minutes, 3);
  assert.ok(Math.abs(p.usd.twilio - (2 * 0.014 + 0.104)) < 1e-9, p.usd.twilio);
  assert.ok(Math.abs(p.usd.llm - (0.1 + 0.05)) < 1e-9, p.usd.llm);
  assert.ok(Math.abs(p.usd.stt - 0.36) < 1e-9, p.usd.stt); // ₹36 at ₹100 to the dollar
  assert.ok(Math.abs(p.usd.tts - 0.30) < 1e-9, p.usd.tts);
  assert.ok(Math.abs(p.usd.total - (p.usd.twilio + p.usd.llm + p.usd.stt + p.usd.tts)) < 1e-12);
  assert.deepStrictEqual(p.missing, []);
});

test('costs: the relay pipeline pays the ConversationRelay rate and no Sarvam; unknown rates are named, not guessed', () => {
  const p = priceCall(sample({ pipeline: 'relay', model: 'some/new-model', stt: { seconds: 0 }, tts: { chars: 0, seconds: 0 } }), RATES);
  assert.ok(Math.abs(p.usd.twilio - (2 * 0.08 + 0.17)) < 1e-9, p.usd.twilio);
  assert.strictEqual(p.usd.llm, 0);
  assert.deepStrictEqual(p.missing, ['groq["some/new-model"]']);
  const q = priceCall(sample(), { ...RATES, twilio: { inboundUsdPerMin: 0.01 } });
  assert.deepStrictEqual(q.missing, ['twilio.outboundUsdPerMin', 'twilio.streamUsdPerMin']);
});

test('costs: summarizeCosts gives totals, the average per call and per minute', () => {
  const s = summarizeCosts([sample(), sample({ call: 'conv-2' })], RATES);
  assert.strictEqual(s.calls, 2);
  assert.strictEqual(s.minutes, 6);
  assert.ok(Math.abs(s.usd.total - 2 * priceCall(sample(), RATES).usd.total) < 1e-9);
  assert.ok(Math.abs(s.perCallUsd - priceCall(sample(), RATES).usd.total) < 1e-9);
  assert.ok(Math.abs(s.perMinuteUsd - s.usd.total / 6) < 1e-9);
});

test('costs: the shipped cost-rates.json has every rate the pricing needs', () => {
  const rates = loadRates(path.join(__dirname, '..', 'cost-rates.json'));
  for (const pipeline of ['relay', 'stream']) {
    for (const model of ['openai/gpt-oss-20b', 'openai/gpt-oss-120b']) {
      assert.deepStrictEqual(priceCall(sample({ pipeline, model }), rates).missing, [], `${pipeline} ${model}`);
    }
  }
});

// --- the log file and the report ---

test('costs: the cost log appends one JSON line per call and npm run cost-report prices it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'costs-'));
  try {
    const file = path.join(dir, 'logs', 'costs.jsonl');
    const ratesFile = path.join(dir, 'rates.json');
    fs.writeFileSync(ratesFile, JSON.stringify(RATES));
    const costLog = createCostLog({ file, log: () => {} });
    costLog.record(sample());
    costLog.record(sample({ call: 'conv-2', ts: '2026-12-14T10:00:00.000Z' }));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepStrictEqual(lines.map((l) => l.call), ['conv-1', 'conv-2']);

    const run = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'cost-report.js'), file, '--rates', ratesFile, ...args],
      { encoding: 'utf8', env: { ...process.env, COST_LOG: '', COST_RATES: '' }, cwd: dir });
    const all = run();
    assert.match(all, /Calls: 2/);
    assert.match(all, /conv-1/);
    assert.match(all, /Average per call: \$0\.\d{4}/);
    const later = run('--since', '2026-12-14');
    assert.match(later, /Calls: 1/);
    assert.doesNotMatch(later, /conv-1 /);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

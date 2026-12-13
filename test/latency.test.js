const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLatencyLog, summarize, percentile } = require('../src/latency');

test('percentiles', () => {
  assert.strictEqual(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.strictEqual(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
  assert.strictEqual(percentile([], 50), null);
});

test('turns are written as JSON lines and summarised against the 1.5 s target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lat-'));
  const file = path.join(dir, 'sub', 'latency.jsonl');
  const log = createLatencyLog({ file, log: () => {} });
  const base = { from: 'hi-IN', to: 'en-US', queueMs: 0, filler: false };
  log.record({ ...base, turn: 1, outcome: 'ok', firstTokenMs: 300, promptToFirstMs: 400, totalMs: 900 });
  log.record({ ...base, turn: 2, outcome: 'ok', firstTokenMs: 900, promptToFirstMs: 1000, totalMs: 1500 });
  log.record({ ...base, turn: 3, outcome: 'error', firstTokenMs: null, promptToFirstMs: null, totalMs: 8000, filler: true });
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.strictEqual(lines.length, 3);
  const s = summarize(lines);
  assert.strictEqual(s.turns, 3);
  assert.deepStrictEqual(s.outcomes, { ok: 2, error: 1 });
  assert.strictEqual(s.promptToFirst.median, 400);
  assert.strictEqual(s.promptToFirst.max, 1000);
  assert.strictEqual(s.pass, true);
  assert.ok(s.byPair['hi-IN>en-US']);
  assert.ok(Math.abs(s.fillerRate - 1 / 3) < 1e-9);
});

// Per-turn timing log for the feasibility report (phase 5).
const fs = require('fs');
const path = require('path');

function createLatencyLog({ file = '', log = console.log } = {}) {
  const entries = [];
  let dirReady = false;
  function record(entry) {
    const e = { ts: new Date().toISOString(), ...entry };
    entries.push(e);
    if (e.pipeline === 'stream') {
      log(`[latency] turn ${e.turn} ${e.from}>${e.to} ${e.outcome}: end of speech → first audio ${fmt(e.endToFirstAudioMs)}, ` +
        `→ last clause audio ${fmt(e.endToLastClauseAudioMs)} (recognizer final +${fmt(e.sttFinalAfterEndMs)}, translate ${fmt(e.translateMs)}, voice ${fmt(e.ttsFirstAudioMs)})`);
    } else log(`[latency] turn ${e.turn} ${e.from}>${e.to} ${e.outcome}: wait ${e.queueMs} ms, first token ${fmt(e.firstTokenMs)}, ` +
      `prompt→first audio text ${fmt(e.promptToFirstMs)}, whole turn ${e.totalMs} ms${e.filler ? ' (filler played)' : ''}`);
    if (!file) return;
    try {
      if (!dirReady) { fs.mkdirSync(path.dirname(file), { recursive: true }); dirReady = true; }
      fs.appendFileSync(file, JSON.stringify(e) + '\n');
    } catch (err) { log(`[latency] could not write ${file}: ${err.message}`); }
  }
  return { record, entries };
}

const fmt = (v) => (v == null ? '-' : `${v} ms`);

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}

function stats(values) {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return { n: v.length, median: percentile(v, 50), p90: percentile(v, 90), max: v.at(-1) ?? null };
}

// Summarises entries: timing stats and outcome counts, overall and per language pair.
function summarize(entries, { targetMs = 1500 } = {}) {
  const ok = entries.filter((e) => e.outcome === 'ok' || e.outcome === 'interrupted');
  const outcomes = {};
  for (const e of entries) outcomes[e.outcome] = (outcomes[e.outcome] || 0) + 1;
  const pairs = {};
  for (const e of ok) (pairs[`${e.from}>${e.to}`] ??= []).push(e.promptToFirstMs);
  const promptToFirst = stats(ok.map((e) => e.promptToFirstMs));
  return {
    turns: entries.length,
    outcomes,
    promptToFirst,
    firstToken: stats(ok.map((e) => e.firstTokenMs)),
    queue: stats(entries.map((e) => e.queueMs)),
    whole: stats(ok.map((e) => e.totalMs)),
    byPair: Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, stats(v)])),
    // streaming pipeline only (empty for the relay pipeline)
    stream: {
      endToFirstAudio: stats(ok.map((e) => e.endToFirstAudioMs)),
      endToLastClauseAudio: stats(ok.map((e) => e.endToLastClauseAudioMs)),
      sttFinalAfterEnd: stats(ok.map((e) => e.sttFinalAfterEndMs)),
      translate: stats(ok.map((e) => e.translateMs)),
      ttsFirstAudio: stats(ok.map((e) => e.ttsFirstAudioMs)),
    },
    fillerRate: entries.length ? entries.filter((e) => e.filler).length / entries.length : 0,
    targetMs,
    pass: promptToFirst.median != null && promptToFirst.median <= targetMs,
  };
}

module.exports = { createLatencyLog, summarize, stats, percentile };

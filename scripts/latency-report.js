#!/usr/bin/env node
// Phase 5: summarises the per-turn timings the server wrote (default logs/latency.jsonl).
//   npm run latency-report               all turns
//   npm run latency-report -- --since 2026-12-20T10:00   only turns after a time
const fs = require('fs');
const { summarize } = require('../src/latency');

try { process.loadEnvFile('.env'); } catch { /* fine */ }
const args = process.argv.slice(2);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((a) => !a.startsWith('--') && a !== opt('--since')) || process.env.LATENCY_LOG || 'logs/latency.jsonl';

if (!fs.existsSync(file)) {
  console.error(`No latency log at ${file} yet. Make a call (or run "npm run simulate -- --log ${file}") first.`);
  process.exit(1);
}
let entries = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
if (opt('--since')) entries = entries.filter((e) => e.ts >= new Date(opt('--since')).toISOString());
const s = summarize(entries);
const row = (name, st) => console.log(`  ${name.padEnd(34)} n=${String(st.n).padEnd(4)} median ${st.median ?? '-'} ms   p90 ${st.p90 ?? '-'} ms   max ${st.max ?? '-'} ms`);

console.log(`Turns: ${s.turns}   outcomes: ${Object.entries(s.outcomes).map(([k, v]) => `${k} ${v}`).join(', ')}`);
row('Speech end → first translated text', s.promptToFirst);
row('Translator first token', s.firstToken);
row('Waiting behind earlier lines', s.queue);
row('Whole turn', s.whole);
for (const [pair, st] of Object.entries(s.byPair)) row(`  ${pair}`, st);
if (s.stream.endToFirstAudio.n) {
  console.log('Streaming pipeline (Sarvam + Groq):');
  row('  End of speech → first audio', s.stream.endToFirstAudio);
  row('  End of speech → last clause audio', s.stream.endToLastClauseAudio);
  row('  Recognizer final after speech end', s.stream.sttFinalAfterEnd);
  row('  Translation of a clause', s.stream.translate);
  row('  Voice: request → first audio', s.stream.ttsFirstAudio);
}
console.log(`  "One moment" filler played on ${(s.fillerRate * 100).toFixed(0)}% of turns`);
console.log(`\nResult: median ${s.promptToFirst.median ?? '-'} ms against a ${s.targetMs} ms target → ${s.pass ? 'PASS' : 'NOT YET'}`);
console.log('For the streaming pipeline "speech end → first translated text" is end of speech → last clause audio. Twilio and the phone network add their own delay on top; time a few turns by ear too.');
if (!s.stream.endToFirstAudio.n) console.log('Twilio adds its own speech-to-text end-of-speech wait and text-to-speech start on top of these numbers; time a few turns by ear too.');

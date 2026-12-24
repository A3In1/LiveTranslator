#!/usr/bin/env node
// Prices the calls the server logged (default logs/costs.jsonl) with the rates in cost-rates.json.
//   npm run cost-report                                    all calls
//   npm run cost-report -- --since 2026-12-20T10:00        only calls after a time
//   npm run cost-report -- --rates my-rates.json           other rates (or COST_RATES=...)
const fs = require('fs');
const path = require('path');
const { summarizeCosts, loadRates } = require('../src/costs');

try { process.loadEnvFile('.env'); } catch { /* fine */ }
const args = process.argv.slice(2);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const values = new Set([opt('--since'), opt('--rates')]);
const file = args.find((a) => !a.startsWith('--') && !values.has(a)) || process.env.COST_LOG || 'logs/costs.jsonl';
const ratesFile = opt('--rates') || process.env.COST_RATES || path.join(__dirname, '..', 'cost-rates.json');

if (!fs.existsSync(file)) {
  console.error(`No cost log at ${file} yet. Make a call (or run "npm run simulate") first.`);
  process.exit(1);
}
let recs = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
if (opt('--since')) recs = recs.filter((r) => r.ts >= new Date(opt('--since')).toISOString());
const s = summarizeCosts(recs, loadRates(ratesFile));

const $ = (v) => `$${v.toFixed(4)}`;
console.log(`Rates: ${ratesFile}`);
console.log(`${'Call'.padEnd(10)} ${'When'.padEnd(17)} ${'Pipeline'.padEnd(13)} ${'Legs (s)'.padEnd(14)} ${'Tokens in+out'.padEnd(14)} ${'Twilio'.padStart(8)} ${'Groq'.padStart(8)} ${'Sarvam'.padStart(8)} ${'Total'.padStart(8)}`);
for (const { rec, price } of s.perCall) {
  const legs = rec.legs.map((l) => `${l.role} ${Math.round(l.seconds)}`).join(', ');
  const tokens = `${rec.llm.promptTokens}+${rec.llm.completionTokens}${rec.llm.missing ? '*' : ''}`;
  console.log(`${rec.call.padEnd(10)} ${rec.ts.slice(0, 16).replace('T', ' ').padEnd(17)} ${`${rec.pipeline}/${rec.mode}`.padEnd(13)} ${legs.padEnd(14)} ${tokens.padEnd(14)} ` +
    `${$(price.usd.twilio).padStart(8)} ${$(price.usd.llm).padStart(8)} ${$(price.usd.stt + price.usd.tts).padStart(8)} ${$(price.usd.total).padStart(8)}`);
}
console.log(`\nCalls: ${s.calls}   billed minutes (all legs): ${s.minutes}`);
console.log(`Total: ${$(s.usd.total)}  (Twilio ${$(s.usd.twilio)}, Groq ${$(s.usd.llm)}, Sarvam speech-to-text ${$(s.usd.stt)}, Sarvam voice ${$(s.usd.tts)})`);
console.log(`Average per call: ${$(s.perCallUsd)}   per billed leg-minute: ${$(s.perMinuteUsd)}`);
if (s.perCall.some(({ rec }) => rec.llm.missing)) console.log('* some translations were cut off before Groq reported their tokens, so those calls are a little under-counted.');
if (s.missing.length) console.log(`\nNot priced (no rate in ${ratesFile}): ${s.missing.join(', ')}`);
console.log('These are the server\'s own measurements priced with estimated rates. Compare with the Twilio, Groq and Sarvam bills after real calls, and fix the rates.');

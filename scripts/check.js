#!/usr/bin/env node
// Phase 0: checks your setup without placing any calls.
//   npm run check
const { loadConfig, missingForPhone } = require('../src/config');
const { createGroqTranslator } = require('../src/translator');

try { process.loadEnvFile('.env'); } catch { console.log('! No .env file yet: copy .env.example to .env and fill it in.\n'); }

const ok = (m) => console.log(`✓ ${m}`);
const bad = (m) => { console.log(`✗ ${m}`); process.exitCode = 1; };
const info = (m) => console.log(`- ${m}`);

async function main() {
  let config;
  try { config = loadConfig(); } catch (err) { return bad(err.message); }
  info(`MODE=${config.mode}, A speaks ${config.langA}, B speaks ${config.langB}, model ${config.groq.model}`);
  const missing = missingForPhone(config);
  if (missing.length) bad(`Missing for a phone test: ${missing.join(', ')}`); else ok('All settings for this mode are filled in');

  if (config.groq.apiKey) {
    const t0 = Date.now();
    let first = null;
    let out = '';
    try {
      for await (const tok of createGroqTranslator(config.groq)('नमस्ते, आप कैसे हैं?', 'hi-IN', 'en-US', [])) {
        first ??= Date.now() - t0;
        out += tok;
      }
      ok(`Groq translated "नमस्ते, आप कैसे हैं?" → "${out.trim()}" (first token ${first} ms, all ${Date.now() - t0} ms)`);
    } catch (err) { bad(`Groq call failed: ${err.message}`); }
  } else info('GROQ_API_KEY not set: skipping the translation check');

  if (config.twilio.accountSid && config.twilio.authToken) {
    try {
      const client = require('twilio')(config.twilio.accountSid, config.twilio.authToken);
      const acct = await client.api.v2010.accounts(config.twilio.accountSid).fetch();
      if (acct.type === 'Trial') info('Twilio account is a Trial: it can only call verified numbers and plays a trial message. Upgrade for the real test.');
      else ok(`Twilio account is ${acct.type} (${acct.status})`);
      if (config.twilio.number) {
        const [num] = await client.incomingPhoneNumbers.list({ phoneNumber: config.twilio.number, limit: 1 });
        if (!num) bad(`TWILIO_NUMBER ${config.twilio.number} is not a number on this account`);
        else {
          ok(`TWILIO_NUMBER belongs to this account (voice capable: ${num.capabilities?.voice})`);
          const want = `https://${config.publicHost}/voice`;
          if (num.voiceUrl === want) ok(`Its voice webhook points at ${want}`);
          else bad(`Its voice webhook is "${num.voiceUrl || '(none)'}"; set it to ${want} (HTTP POST)`);
        }
      }
    } catch (err) { bad(`Twilio check failed: ${err.message}`); }
  } else info('Twilio credentials not set: skipping the Twilio check');

  if (config.publicHost) {
    try {
      const res = await fetch(`https://${config.publicHost}/health`, { signal: AbortSignal.timeout(5000) });
      const body = await res.json();
      ok(`Server reachable through https://${config.publicHost} (mode ${body.mode})`);
    } catch { info(`https://${config.publicHost}/health did not answer: start ngrok and "npm start" first`); }
  }
}

main();

#!/usr/bin/env node
// Phase 0: checks your setup without placing any calls.
//   npm run check
const { loadConfig, missingForPhone } = require('../src/config');
const { createGroqTranslator } = require('../src/translator');
const { createSarvamTts } = require('../src/tts/sarvam');
const { createSarvamStt } = require('../src/stt/sarvam');
const { frames } = require('../src/media/mulaw');

try { process.loadEnvFile('.env'); } catch { console.log('! No .env file yet: copy .env.example to .env and fill it in.\n'); }

const ok = (m) => console.log(`✓ ${m}`);
const bad = (m) => { console.log(`✗ ${m}`); process.exitCode = 1; };
const info = (m) => console.log(`- ${m}`);

async function main() {
  let config;
  try { config = loadConfig(); } catch (err) { return bad(err.message); }
  info(`MODE=${config.mode}, PIPELINE=${config.pipeline}, A speaks ${config.langA}, B speaks ${config.langB}, model ${config.groq.model}`);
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

  if (config.sarvam.apiKey) await checkSarvam(config);
  else if (config.pipeline === 'stream') info('SARVAM_API_KEY not set: skipping the Sarvam check (the stream pipeline needs it for phone calls)');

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

// Says a Kannada line with Sarvam's voice, then feeds that audio, at phone speed, to Sarvam's
// recognizer with the language left on auto: checks the key, both models, 8 kHz mu-law and
// language detection in one go, and times each.
async function checkSarvam(config) {
  const text = 'ನಮಸ್ಕಾರ, ಫ್ಲಾಟ್ ಸಂಖ್ಯೆ ಹನ್ನೆರಡು.';
  let audio;
  try {
    const s = createSarvamTts({ apiKey: config.sarvam.apiKey, model: config.sarvam.ttsModel, voices: config.sarvam.voices, log: { error() {} } }).open({ lang: 'kn-IN' });
    const t0 = Date.now();
    let first = null;
    const chunks = [];
    try { for await (const c of s.synth(text)) { first ??= Date.now() - t0; chunks.push(c); } } finally { s.close(); }
    audio = Buffer.concat(chunks);
    ok(`Sarvam voice (${config.sarvam.ttsModel}) said a Kannada line: first audio ${first} ms, ${(audio.length / 8000).toFixed(1)} s of 8 kHz audio`);
  } catch (err) { return bad(`Sarvam text-to-speech failed: ${err.message}`); }

  let stt;
  try {
    stt = createSarvamStt({ apiKey: config.sarvam.apiKey, model: config.sarvam.sttModel, streamType: config.sarvam.sttStreamType, silenceMs: config.sarvam.silenceMs, log: { error() {} } }).open({});
    const result = await new Promise((resolve, reject) => {
      let endAt = null;
      const timer = setTimeout(() => reject(new Error('no transcript within 15 s')), 15000);
      stt.on('final', (f) => { clearTimeout(timer); resolve({ ...f, ms: endAt ? Date.now() - endAt : null }); });
      stt.on('error', (e) => { if (e.fatal) { clearTimeout(timer); reject(e); } });
      const fr = [...frames(Buffer.concat([audio, Buffer.alloc(8000 * 2, 0xff)]))]; // then 2 s of silence
      let i = 0;
      const tick = setInterval(() => {
        if (i >= fr.length) return clearInterval(tick);
        stt.write(fr[i++]);
        if (i * 160 >= audio.length && !endAt) endAt = Date.now();
      }, 20);
    });
    ok(`Sarvam recognizer (${config.sarvam.sttModel}) heard: "${result.text}" (language ${result.language || 'not reported'}, final ${result.ms} ms after the speech ended)`);
  } catch (err) { bad(`Sarvam speech-to-text failed: ${err.message}`); } finally { stt?.close(); }
}

main();

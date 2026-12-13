#!/usr/bin/env node
// Runs a whole call through the streaming pipeline locally: the real server, a fake Twilio client,
// and two fake phones that stream 8 kHz mu-law audio in real time over Twilio's Media Streams
// protocol. A rider speaks Hindi, a customer speaks Kannada.
//
// Each provider is real when its key is in .env and a stand-in otherwise:
//   SARVAM_API_KEY -> Sarvam speech in (Saaras v4) and out (Bulbul v4 Flash); else mock recognizer and voice
//   GROQ_API_KEY   -> Groq translation and summaries; else a mock translator that tags each line
//
//   npm run simulate:stream                   the scripted call
//   npm run simulate:stream -- --mock         ignore the keys, use the stand-ins
//   npm run simulate:stream -- --clips DIR    use recordings DIR/a1.wav, b1.wav, ... (see sim/clips.js)
//   npm run simulate:stream -- --barge-in     B talks over a translation
//   npm run simulate:stream -- --no-clauses   translate whole sentences only (to compare the delay)
//   npm run simulate:stream -- --save DIR     save what each phone heard as WAV files
//   npm run simulate:stream -- --log FILE     append per-turn timings (then: npm run latency-report -- FILE)
//   npm run simulate:stream -- --costs FILE   append what each call used (then: npm run cost-report -- FILE)
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../src/config');
const { createProviders } = require('../src/providers');
const { createLatencyLog, summarize, stats } = require('../src/latency');
const { startHarness } = require('../sim/harness');
const { createCostLog } = require('../src/costs');
const { STREAM_SCRIPT, clipFor, CLIP_DIR } = require('../sim/clips');
const { writeWav } = require('../src/media/wav');

try { process.loadEnvFile('.env'); } catch { /* no .env: fine */ }

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const A_NUM = '+919900000001'; // the rider: language already known ("My language: Hindi")
const B_NUM = '+919900000002'; // the customer: unknown, detected from the first thing they say

const env = {
  ...process.env, PIPELINE: 'stream', MODE: 'bridge', LANG_A: 'hi-IN', LANG_B: 'kn-IN', B_NUMBER: B_NUM,
  DIRECTORY_FILE: '', SUMMARY_LOG: '', SMS_SUMMARY: 'on', // texts go to the fake Twilio client only
  LATENCY_LOG: opt('--log') ?? '',
};
if (flag('--no-clauses')) env.CLAUSES = 'off';
const config = { ...loadConfig(env), goodbyeMs: 300 };
const forceMock = flag('--mock');
const clipDir = opt('--clips') || CLIP_DIR;

const quietLog = { log: () => {}, error: (...a) => console.error('  [server]', ...a) };
const latency = createLatencyLog({ file: config.latencyLog, log: () => {} });
const costs = createCostLog({ file: opt('--costs') ?? '', log: () => {} }); // then: npm run cost-report -- FILE
let providers;

async function main() {
  const h = await startHarness({
    config, latency, costs, log: quietLog,
    build: (twilioClient) => {
      providers = createProviders(config, { allowMocks: true, forceMock, twilioClient, log: quietLog });
      providers.directory.set(A_NUM, 'hi-IN');
      return providers;
    },
  });
  const { names, real } = providers;
  console.log('Streaming pipeline, simulated call: A (rider, Hindi) ⇄ B (customer, Kannada).');
  console.log(`  speech in:  ${names.stt}\n  translation: ${names.translate}\n  speech out: ${names.tts}`);
  console.log(`  clauses ${config.stream.clauses ? `on (at least ${config.stream.clauseMinWords} words)` : 'off'}, number guard ${config.guard ? 'on' : 'off'}, B's language: detected from speech\n`);

  const bridge = h.bridge;
  const role = (sid) => bridge.sessions.get(sid)?.role ?? '?';
  bridge.events.on('say', (e) => console.log(`  ${e.role} hears (${e.lang})${e.kind === 'turn' ? '' : ` [${e.kind}]`}: ${e.text}${e.fixed ? '   [plays in full]' : ''}`));
  bridge.events.on('lang', (e) => console.log(`  * ${e.role}'s language detected: ${e.lang} (remembered for their number)`));
  bridge.events.on('transcript', (e) => { if (e.final) console.log(`  ${e.role} heard by recognizer: ${e.text}`); });
  bridge.events.on('clause', (e) => console.log(`  → clause sent to translator early (${role(e.sid)}): ${e.text}`));
  bridge.events.on('turn', (r) => console.log(`  [delay] end of speech → first audio ${fmt(r.endToFirstAudioMs)}, → last clause audio ${fmt(r.endToLastClauseAudioMs)}; ` +
    `recognizer final +${fmt(r.sttFinalAfterEndMs)}, translate ${fmt(r.translateMs)}, voice first audio ${fmt(r.ttsFirstAudioMs)} (${r.outcome})`));
  bridge.events.on('summaries', (recs) => { for (const s of recs) console.log(`  * Summary text to ${s.role} (${s.lang}, SMS ${s.sms}): ${s.text}`); });

  const usedSynthetic = [];
  const phoneMeasured = [];
  try {
    const { a, b } = await h.callIn('CA_SIM_A', A_NUM);
    console.log('* A calls; B\'s phone rings');
    await sleep(600);
    console.log('* B answers');
    await b.connect();
    await Promise.all([a.waitQuiet(600), b.waitQuiet(600)]);
    const phones = { a, b };

    async function speak(line) {
      const speaker = phones[line.who];
      const listener = phones[line.who === 'a' ? 'b' : 'a'];
      const clip = clipFor(line, clipDir);
      if (clip.synthetic) usedSynthetic.push(line.id);
      if (clip.synthetic && real.sarvam) console.log(`  (no recording for ${line.id}: synthetic audio has no words, so Sarvam will hear nothing useful. Run npm run make-clips first.)`);
      if (providers.stt.expect) providers.stt.expect(speaker.callSid, line.text, { speechMs: clip.speechMs });
      console.log(`\n${line.who.toUpperCase()} says (${line.lang}, ${(clip.speechMs / 1000).toFixed(1)} s${clip.synthetic ? ', synthetic audio' : ''}): ${line.text}`);
      const firstHeard = new Promise((r) => listener.once('audioStart', r));
      await speaker.say(clip.audio);
      const end = speaker.speechEndAt;
      const heardAt = await Promise.race([firstHeard, sleep(15000).then(() => null)]);
      await listener.waitQuiet(900);
      if (heardAt) phoneMeasured.push(heardAt - end);
      if (heardAt) console.log(`  [phone] ${listener.name} started hearing the translation ${heardAt - end >= 0 ? `${heardAt - end} ms after` : `${end - heardAt} ms before`} ${speaker.name} stopped talking`);
    }

    for (const line of STREAM_SCRIPT) await speak(line);

    if (flag('--barge-in')) {
      console.log('\n* B talks over a long translation that is playing to B');
      const long = { id: 'a_long', who: 'a', lang: 'hi-IN', text: 'सुनिए, एक बात और है, कल भी मुझे इसी बिल्डिंग में डिलीवरी करनी है और गार्ड ने मुझे बहुत देर तक रोका था, तो आप उनसे बात कर लीजिए।' };
      const clip = clipFor(long, clipDir);
      providers.stt.expect?.(a.callSid, long.text, { speechMs: clip.speechMs });
      const started = new Promise((r) => b.once('audioStart', r));
      const aDone = a.say(clip.audio);
      await aDone;
      await started;
      await sleep(700);
      const cut = { id: 'b_cut', who: 'b', lang: 'kn-IN', text: 'ಒಂದು ನಿಮಿಷ, ಒಂದು ನಿಮಿಷ.' };
      const cutClip = clipFor(cut, clipDir);
      providers.stt.expect?.(b.callSid, cut.text, { speechMs: cutClip.speechMs });
      await b.say(cutClip.audio);
      console.log(`  B's playback cleared ${b.clears} time(s): the rest of that translation was dropped`);
      await sleep(1500);
      await Promise.all([a.waitQuiet(900), b.waitQuiet(900)]);
    }

    console.log('\n* B hangs up');
    b.hangUp();
    await a.waitQuiet(1200).catch(() => {});
    // the goodbye plays, then A is hung up; summaries are written
    for (let i = 0; i < 80 && !h.twilioClient.updates.length; i++) await sleep(100);
    await sleep(300);
    console.log(`* Server ended A's call: ${h.twilioClient.updates.map((u) => `${u.sid} → ${u.status}`).join(', ') || 'no'}`);
    console.log(`* Texts sent (to the fake Twilio client): ${h.twilioClient.sent.length}`);

    const dir = opt('--save');
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      for (const p of [a, b]) writeWav(path.join(dir, `${p.name}-heard.wav`), Buffer.concat(p.recording));
      console.log(`* Saved what each phone heard to ${dir}/A-heard.wav and B-heard.wav`);
    }
    report(phoneMeasured, usedSynthetic);
  } finally {
    await h.stop();
  }
}

const fmt = (v) => (v == null ? '-' : `${v} ms`);

function report(phoneMeasured, usedSynthetic) {
  const e = latency.entries;
  if (!e.length) return;
  const s = summarize(e);
  const st = (k) => stats(e.map((x) => x[k]));
  const line = (label, k) => { const x = st(k); console.log(`  ${label.padEnd(44)} median ${fmt(x.median)}, p90 ${fmt(x.p90)}`); };
  console.log(`\nDelay over ${s.turns} turns (${JSON.stringify(s.outcomes)}):`);
  line('end of speech → first translated audio', 'endToFirstAudioMs');
  line('end of speech → last clause\'s audio', 'endToLastClauseAudioMs');
  line('recognizer final after end of speech', 'sttFinalAfterEndMs');
  line('first clause cut before end of speech', 'firstClauseBeforeEndMs');
  line('translation of a clause', 'translateMs');
  line('voice: request → first audio', 'ttsFirstAudioMs');
  const pm = stats(phoneMeasured);
  console.log(`  ${'measured at the fake phones'.padEnd(44)} median ${fmt(pm.median)}, p90 ${fmt(pm.p90)}`);
  const parts = [];
  if (!providers.real.sarvam) parts.push('speech in and out are stand-ins with set delays (recognizer final 150 ms after its 500 ms silence wait, voice 200 ms to first audio)');
  if (!providers.real.groq) parts.push('translation is a mock (40 ms per word)');
  if (parts.length) console.log(`  These numbers show the pipeline's own timing; ${parts.join('; ')}. Real numbers need the keys in .env.`);
  if (usedSynthetic.length && providers.real.sarvam) console.log(`  Lines ${usedSynthetic.join(', ')} used synthetic audio, which Sarvam cannot understand.`);
  console.log('  Not included: Twilio and phone network delay (roughly 100 to 300 ms each way, to be measured on a real call).');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });

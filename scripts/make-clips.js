#!/usr/bin/env node
// Makes real spoken Hindi and Kannada recordings of the simulator's demo lines with Sarvam's
// Bulbul voice, saved as sim/clips/<id>.wav (8 kHz mu-law, phone quality). With them, the
// streaming simulator can run against real Sarvam speech recognition.
//   npm run make-clips              all lines that don't have a recording yet
//   npm run make-clips -- --force   remake them all
// Needs SARVAM_API_KEY. Each line is one short text-to-speech request (a few paise each).
// Your own recordings work too: any WAV file named a1.wav, b1.wav, ... in sim/clips.
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../src/config');
const { createSarvamTts } = require('../src/tts/sarvam');
const { writeWav } = require('../src/media/wav');
const { STREAM_SCRIPT, CLIP_DIR } = require('../sim/clips');

try { process.loadEnvFile('.env'); } catch { /* fine */ }

async function main() {
  const config = loadConfig({ ...process.env, PIPELINE: 'stream' });
  if (!config.sarvam.apiKey) {
    console.error('SARVAM_API_KEY is not set (in .env or the environment). The simulator still runs without it, using synthetic audio and the mock recognizer.');
    process.exit(1);
  }
  const force = process.argv.includes('--force');
  fs.mkdirSync(CLIP_DIR, { recursive: true });
  // a different voice for each person, so the recordings sound like two people
  const voices = { a: { hi: 'shubh_hi_customer' }, b: { kn: 'chaitra_kn_conversation' } };
  for (const line of STREAM_SCRIPT) {
    const file = path.join(CLIP_DIR, `${line.id}.wav`);
    if (fs.existsSync(file) && !force) { console.log(`- ${line.id}: already there`); continue; }
    const tts = createSarvamTts({ apiKey: config.sarvam.apiKey, model: config.sarvam.ttsModel, voices: { ...config.sarvam.voices, ...voices[line.who] }, log: console });
    const s = tts.open({ lang: line.lang });
    const t0 = Date.now();
    let first = null;
    const chunks = [];
    try {
      for await (const c of s.synth(line.text)) { first ??= Date.now() - t0; chunks.push(c); }
    } finally { s.close(); }
    const audio = Buffer.concat(chunks);
    writeWav(file, audio);
    console.log(`✓ ${line.id} (${line.lang}): ${(audio.length / 8000).toFixed(1)} s of audio, first audio after ${first} ms → ${path.relative(process.cwd(), file)}`);
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });

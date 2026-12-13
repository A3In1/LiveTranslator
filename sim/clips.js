// The demo call for the streaming simulator: a rider who speaks Hindi (A) and a customer who
// speaks Kannada (B), as in the pitch's demo script, with a flat number, an OTP and some Hinglish.
//
// Each line needs audio. In order of preference:
//   1. sim/clips/<id>.wav, a real recording (yours, or made by `npm run make-clips` with Sarvam's voice)
//   2. a synthetic "speech-like" clip: bursts of voiced noise shaped like syllables, with short pauses at
//      commas. It has no words in it, so it only works with the mock recognizer, which is told the line.
const fs = require('fs');
const path = require('path');
const { encode, SAMPLE_RATE, silence } = require('../src/media/mulaw');
const { readWav } = require('../src/media/wav');

const CLIP_DIR = path.join(__dirname, 'clips');

const STREAM_SCRIPT = [
  { id: 'a1', who: 'a', lang: 'hi-IN', text: 'नमस्ते, मैं आपका डिलीवरी पार्टनर हूँ और मैं गेट पर खड़ा हूँ, कौन सा टावर है?' },
  { id: 'b1', who: 'b', lang: 'kn-IN', text: 'ನಮಸ್ಕಾರ, ಟವರ್ ಬಿ ಗೆ ಬನ್ನಿ, ಫ್ಲಾಟ್ 1204, ಒಟಿಪಿ 4821.' },
  { id: 'a2', who: 'a', lang: 'hi-IN', text: 'ठीक है मैडम, मैं पाँच मिनट में पहुँच रहा हूँ और लिफ्ट के पास कॉल करूँगा।' },
  { id: 'b2', who: 'b', lang: 'kn-IN', text: 'ಸರಿ, ನಾನು ಕೆಳಗೆ ಬರುತ್ತೇನೆ, ಆದರೆ ಗೇಟ್ 2 ಹತ್ತಿರ ಕಾಯಿರಿ.' },
  { id: 'a3', who: 'a', lang: 'hi-IN', text: 'Okay madam, मैं gate number 2 पर wait करता हूँ।' },
];

// A deterministic pseudo-random generator, so synthetic clips are the same every run.
function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return ((x >>> 0) / 4294967296) * 2 - 1; };
}

// Speech-like audio for a line: ~5 syllables a second, 70 ms between words, 280 ms at a comma.
// Returns { audio, speechMs } (speechMs: from the first to the last voiced sample).
function synthesize(text, { seed = 7, level = 6000, msPerSyllable = 190 } = {}) {
  const rand = rng(seed + text.length);
  const parts = [];
  const lead = silence(200);
  parts.push(lead);
  const words = text.split(/\s+/).filter(Boolean);
  words.forEach((w, wi) => {
    const syllables = Math.max(1, Math.round([...w.replace(/[,.।?!]/g, '')].length / 2.5));
    const n = Math.round((syllables * msPerSyllable / 1000) * SAMPLE_RATE);
    const pcm = new Int16Array(n);
    const f0 = 140 + 40 * Math.sin(wi);
    for (let i = 0; i < n; i++) {
      const t = i / SAMPLE_RATE;
      const env = Math.sin(Math.PI * ((t * 1000) % msPerSyllable) / msPerSyllable) ** 0.7;
      const voiced = Math.sin(2 * Math.PI * f0 * t) + 0.5 * Math.sin(2 * Math.PI * 2 * f0 * t) + 0.25 * Math.sin(2 * Math.PI * 3 * f0 * t);
      pcm[i] = Math.round(level * env * (0.7 * voiced / 1.75 + 0.3 * rand()));
    }
    parts.push(encode(pcm));
    if (wi < words.length - 1) parts.push(silence(/[,।]$/.test(w) ? 280 : 70));
  });
  const audio = Buffer.concat(parts);
  return { audio, speechMs: ((audio.length - lead.length) / SAMPLE_RATE) * 1000, synthetic: true };
}

// The audio for a script line: a recording if there is one, else synthetic.
function clipFor(line, dir = CLIP_DIR) {
  const file = path.join(dir, `${line.id}.wav`);
  if (fs.existsSync(file)) {
    const audio = readWav(file);
    return { audio, speechMs: (audio.length / SAMPLE_RATE) * 1000, synthetic: false, file };
  }
  return synthesize(line.text);
}

module.exports = { STREAM_SCRIPT, synthesize, clipFor, CLIP_DIR };

// Minimal WAV reading and writing, so recorded clips can be fed through the pipeline and what the
// listener heard can be saved and played back. Reads 16-bit PCM (any rate, mono or stereo), 8-bit
// mu-law and 32-bit float; always returns 8 kHz mu-law, the phone format.
const fs = require('fs');
const { encode, decode, SAMPLE_RATE } = require('./mulaw');

function readWav(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${file} is not a WAV file`);
  let fmt = null;
  let data = null;
  for (let p = 12; p + 8 <= b.length;) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    const body = b.subarray(p + 8, p + 8 + size);
    if (id === 'fmt ') fmt = { format: body.readUInt16LE(0), channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    if (id === 'data') data = body;
    p += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error(`${file}: no fmt or data chunk`);
  let samples; // Float32Array, mono, -1..1
  const frames = Math.floor(data.length / ((fmt.bits / 8) * fmt.channels));
  samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) {
      const k = i * fmt.channels + c;
      if (fmt.format === 7 && fmt.bits === 8) sum += decode(data.subarray(k, k + 1))[0] / 32768;
      else if (fmt.format === 3 && fmt.bits === 32) sum += data.readFloatLE(k * 4);
      else if (fmt.bits === 16) sum += data.readInt16LE(k * 2) / 32768;
      else throw new Error(`${file}: unsupported WAV format ${fmt.format}/${fmt.bits}-bit (use 16-bit PCM)`);
    }
    samples[i] = sum / fmt.channels;
  }
  // Linear resampling to 8 kHz is plenty for speech recognition tests.
  const ratio = fmt.rate / SAMPLE_RATE;
  const n = Math.floor(samples.length / ratio);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const x = i * ratio;
    const j = Math.floor(x);
    const f = x - j;
    const v = (samples[j] ?? 0) * (1 - f) + (samples[j + 1] ?? samples[j] ?? 0) * f;
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  return encode(pcm);
}

// Writes 8 kHz mu-law audio as a 16-bit PCM WAV, which every player opens.
function writeWav(file, mulawBuf) {
  const pcm = decode(mulawBuf);
  const data = Buffer.alloc(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) data.writeInt16LE(pcm[i], i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SAMPLE_RATE, 24); h.writeUInt32LE(SAMPLE_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

module.exports = { readWav, writeWav };

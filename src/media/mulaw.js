// G.711 mu-law helpers. Twilio Media Streams carry 8 kHz mono mu-law in 20 ms frames (160 bytes),
// which is also what Sarvam takes in and gives back, so audio is never converted on a real call.
// These helpers are for the simulator, the mocks and the local voice detector.
const SAMPLE_RATE = 8000;
const FRAME_BYTES = 160; // 20 ms
const BIAS = 0x84;
const CLIP = 32635;

const DECODE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let s = ((mantissa << 3) + BIAS) << exponent;
  s -= BIAS;
  DECODE[i] = sign ? -s : s;
}

function encodeSample(pcm) {
  let s = Math.max(-CLIP, Math.min(CLIP, pcm | 0));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

// Int16Array (or array of numbers) -> Buffer of mu-law bytes
function encode(pcm) {
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = encodeSample(pcm[i]);
  return out;
}

// Buffer of mu-law bytes -> Int16Array
function decode(buf) {
  const out = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = DECODE[buf[i]];
  return out;
}

// Root mean square level of a mu-law buffer, 0 to 32767.
function rms(buf) {
  if (!buf.length) return 0;
  let sum = 0;
  for (let i = 0; i < buf.length; i++) { const v = DECODE[buf[i]]; sum += v * v; }
  return Math.sqrt(sum / buf.length);
}

const SILENCE_BYTE = 0xff; // mu-law zero
const silence = (ms) => Buffer.alloc(Math.round((ms / 1000) * SAMPLE_RATE), SILENCE_BYTE);
const durationMs = (bytes) => (bytes / SAMPLE_RATE) * 1000;

// Splits a buffer into 20 ms frames (the last one padded with silence).
function frames(buf, frameBytes = FRAME_BYTES) {
  const out = [];
  for (let i = 0; i < buf.length; i += frameBytes) {
    let f = buf.subarray(i, i + frameBytes);
    if (f.length < frameBytes) f = Buffer.concat([f, Buffer.alloc(frameBytes - f.length, SILENCE_BYTE)]);
    out.push(f);
  }
  return out;
}

module.exports = { SAMPLE_RATE, FRAME_BYTES, encode, decode, rms, silence, durationMs, frames, SILENCE_BYTE };

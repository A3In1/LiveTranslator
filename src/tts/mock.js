// Offline stand-in for streaming speech. It "speaks" a hum shaped like syllables, about as long as
// the line would take to say, after a first-audio delay you can set (Sarvam claims under 250 ms).
// Good enough to test timing, ordering, barge-in and the Twilio audio path without a key.
const { encode, SAMPLE_RATE } = require('../media/mulaw');

function humFor(text, msPerChar) {
  const ms = Math.max(300, String(text).length * msPerChar);
  const n = Math.round((ms / 1000) * SAMPLE_RATE);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const syllable = 0.5 - 0.5 * Math.cos(2 * Math.PI * 4 * t); // 4 syllables a second
    pcm[i] = Math.round(4000 * syllable * (Math.sin(2 * Math.PI * 180 * t) + 0.4 * Math.sin(2 * Math.PI * 360 * t)));
  }
  return encode(pcm);
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
});

function createMockTts({ firstAudioMs = 200, msPerChar = 65, chunkMs = 200, fail = null } = {}) {
  const spoken = []; // { lang, text } for tests
  function open({ lang } = {}) {
    async function* synth(text, { lang: l = lang, signal } = {}) {
      spoken.push({ lang: l, text });
      if (fail?.(text, l)) throw new Error('mock speech failed');
      await sleep(firstAudioMs, signal);
      const audio = humFor(text, msPerChar);
      const step = Math.round((chunkMs / 1000) * SAMPLE_RATE);
      for (let i = 0; i < audio.length; i += step) {
        signal?.throwIfAborted();
        yield audio.subarray(i, i + step);
        await sleep(5, signal); // generated faster than real time, as real speech engines are
      }
    }
    return { synth, close() {}, provider: 'mock' };
  }
  return { open, spoken, name: `mock (${firstAudioMs} ms to first audio)` };
}

module.exports = { createMockTts, humFor };

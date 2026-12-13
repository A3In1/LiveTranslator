// Offline stand-in for streaming speech recognition, used by the simulator and the tests.
// It really listens to the audio: a simple loudness detector finds where speech starts and stops.
// What was said comes from a script (the simulator knows the line behind each clip), revealed word
// by word as the speech goes on, like a real recognizer's partial transcripts.
//
//   const stt = createMockStt();
//   stt.expect('CA_A', 'मैं गेट पर हूँ, कौन सा टावर?', { speechMs: 2400 })  // the next thing A says
const { EventEmitter } = require('events');
const { rms, FRAME_BYTES } = require('../media/mulaw');
const { detectByScript } = require('../langs');

function createMockStt({ threshold = 400, silenceMs = 500, partialEveryMs = 200, finalDelayMs = 150, msPerWord = 380, minSpeechMs = 120 } = {}) {
  const scripts = new Map(); // key -> [{ text, speechMs }]

  function expect(key, text, { speechMs } = {}) {
    if (!scripts.has(key)) scripts.set(key, []);
    scripts.get(key).push({ text, speechMs });
  }

  function open({ lang, key } = {}) {
    const ev = new EventEmitter();
    let closed = false;
    let carry = Buffer.alloc(0);
    let idx = -1;
    let inSpeech = false;
    let speechMs = 0; // audio time spoken in this utterance
    let quietMs = 0;
    let lastPartialAt = 0;
    let lastPartialText = '';
    let line = null;

    function startUtterance() {
      idx++;
      inSpeech = true;
      speechMs = 0;
      quietMs = 0;
      lastPartialAt = 0;
      lastPartialText = '';
      line = scripts.get(key)?.shift() ?? { text: '' };
      ev.emit('speechStart', { idx });
    }

    function language() {
      return lang ? null : detectByScript(line?.text); // like Sarvam: only reported when not pinned
    }

    function partial() {
      const words = line.text.split(/\s+/).filter(Boolean);
      const total = line.speechMs || words.length * msPerWord;
      const n = Math.min(words.length, Math.floor((speechMs / total) * words.length));
      const text = words.slice(0, n).join(' ');
      if (text && text !== lastPartialText) {
        lastPartialText = text;
        ev.emit('partial', { text, idx, language: language() });
      }
    }

    function endUtterance() {
      inSpeech = false;
      const done = { text: line.text, idx, language: language() };
      ev.emit('speechEnd', { idx });
      setTimeout(() => { if (!closed && done.text) ev.emit('final', done); }, finalDelayMs);
    }

    function frame(f) {
      const loud = rms(f) > threshold;
      if (!inSpeech) { if (loud) startUtterance(); else return; }
      speechMs += 20;
      if (loud) quietMs = 0; else quietMs += 20;
      if (speechMs - lastPartialAt >= partialEveryMs) { lastPartialAt = speechMs; partial(); }
      if (quietMs >= silenceMs) {
        if (speechMs - quietMs < minSpeechMs) { inSpeech = false; idx--; scripts.get(key)?.unshift(line); return; } // a click, not speech
        endUtterance();
      }
    }

    function write(buf) {
      if (closed) return;
      carry = Buffer.concat([carry, buf]);
      while (carry.length >= FRAME_BYTES) {
        frame(carry.subarray(0, FRAME_BYTES));
        carry = carry.subarray(FRAME_BYTES);
      }
    }

    return Object.assign(ev, {
      write,
      setLanguage(l) { lang = l; },
      close() { closed = true; },
      get lang() { return lang; },
      provider: 'mock',
    });
  }

  return { open, expect, scripts, name: 'mock (loudness detector + script)' };
}

module.exports = { createMockStt };

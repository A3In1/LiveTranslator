// Unit tests for the streaming pipeline's building blocks.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mulaw = require('../src/media/mulaw');
const { readWav, writeWav } = require('../src/media/wav');
const { protect, restore, spellDigits, guardTranslator, spokenToDigits, toAscii } = require('../src/guard');
const { createClauseCutter } = require('../src/clauses');
const { createDirectory } = require('../src/directory');
const { sarvamCode, detectByScript, matchLang } = require('../src/langs');
const { summarize, createMockCompleter, createSummarizer } = require('../src/summary');

test('mu-law: encode and decode round trip, silence and frames', () => {
  const pcm = Int16Array.from([0, 1000, -1000, 8000, -8000, 30000, -30000]);
  const back = mulaw.decode(mulaw.encode(pcm));
  pcm.forEach((v, i) => assert.ok(Math.abs(back[i] - v) <= Math.max(16, Math.abs(v) * 0.07), `${v} vs ${back[i]}`));
  const s = mulaw.silence(100);
  assert.strictEqual(s.length, 800);
  assert.ok(mulaw.rms(s) < 10);
  assert.strictEqual(mulaw.durationMs(s.length), 100);
  assert.strictEqual([...mulaw.frames(Buffer.alloc(400))].length, 3); // 160 + 160 + 80
});

test('wav: writes and reads back 8 kHz mu-law, resamples 16 kHz PCM', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-'));
  const tone = Int16Array.from({ length: 8000 }, (_, i) => Math.round(8000 * Math.sin(i / 5)));
  const f = path.join(dir, 'a.wav');
  writeWav(f, mulaw.encode(tone));
  const back = readWav(f);
  assert.strictEqual(back.length, 8000);
  assert.ok(mulaw.rms(back) > 3000);
  // a 16 kHz PCM16 file becomes half as many 8 kHz samples
  const pcm16k = Buffer.alloc(16000 * 2);
  for (let i = 0; i < 16000; i++) pcm16k.writeInt16LE(Math.round(8000 * Math.sin(i / 10)), i * 2);
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm16k.length, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12);
  hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(16000, 24);
  hdr.writeUInt32LE(32000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(pcm16k.length, 40);
  fs.writeFileSync(path.join(dir, 'b.wav'), Buffer.concat([hdr, pcm16k]));
  assert.strictEqual(readWav(path.join(dir, 'b.wav')).length, 8000);
});

test('guard: protects numbers and restores them exactly, spelled for speech', () => {
  const p = protect('ಫ್ಲಾಟ್ 1204, ಒಟಿಪಿ 4821, 10:30 ಕ್ಕೆ ₹1,500');
  assert.strictEqual(p.text, 'ಫ್ಲಾಟ್ [#1], ಒಟಿಪಿ [#2], [#3] ಕ್ಕೆ [#4]');
  assert.deepStrictEqual(p.items.map((i) => i.digits), ['1204', '4821', '1030', '1500']);
  const spoken = restore('फ्लैट [#1], ओटीपी [#2], [#3] बजे [#4]', p.items, 'hi-IN');
  assert.strictEqual(spoken, 'फ्लैट एक दो शून्य चार, ओटीपी चार आठ दो एक, 10:30 बजे ₹1,500');
  const written = restore('Flat [#1], OTP [#2]', p.items, 'en-US', { mode: 'written' });
  assert.match(written, /^Flat 1204, OTP 4821/);
  assert.ok(written.includes('10:30') && written.includes('₹1,500'), 'numbers the model dropped are added back');
});

test('guard: small numbers stay as written; long ones are grouped', () => {
  assert.strictEqual(protect('gate 2').items[0].spell, false);
  assert.strictEqual(spellDigits('9845012345', 'en-US'), 'nine eight four five zero, one two three four five');
  assert.strictEqual(spellDigits('560034', 'en-US'), 'five six zero zero three four');
  assert.strictEqual(toAscii('१२०४ ೪೮೨೧'), '1204 4821');
  assert.strictEqual(spokenToDigits('otp is four eight two one'), 'otp is 4821');
});

test('guard: wraps a streaming translator and fixes numbers on the fly', async () => {
  const items = [];
  const inner = async function* (text) { yield 'Flat [#'; yield '1], OTP'; yield ' code'; }; // model dropped [#2]
  const t = guardTranslator(inner, { onItems: (i) => items.push(...i) });
  let out = '';
  for await (const tok of t('ಫ್ಲಾಟ್ 1204, ಒಟಿಪಿ 4821', 'kn-IN', 'en-US')) out += tok;
  assert.strictEqual(items.length, 2);
  assert.ok(out.includes('one two zero four'));
  assert.ok(out.includes('four eight two one'), `missing number added back: ${out}`);
  assert.ok(!out.includes('[#'));
});

test('clauses: cuts stable partials at punctuation and joiners, finishes on final', () => {
  const c = createClauseCutter({ minWords: 4 });
  const seen = [];
  const steps = ['नमस्ते, मैं', 'नमस्ते, मैं आपका डिलीवरी', 'नमस्ते, मैं आपका डिलीवरी पार्टनर हूँ', 'नमस्ते, मैं आपका डिलीवरी पार्टनर हूँ और मैं', 'नमस्ते, मैं आपका डिलीवरी पार्टनर हूँ और मैं गेट पर'];
  for (const s of steps) seen.push(...c.partial(s));
  assert.deepStrictEqual(seen, ['नमस्ते, मैं आपका डिलीवरी पार्टनर हूँ']);
  assert.deepStrictEqual(c.final('नमस्ते, मैं आपका डिलीवरी पार्टनर हूँ और मैं गेट पर हूँ।'), ['और मैं गेट पर हूँ।']);
  // after final the cutter starts again
  assert.deepStrictEqual(c.final('हाँ'), ['हाँ']);
});

test('clauses: a long run without punctuation is cut at the word limit', () => {
  const c = createClauseCutter({ minWords: 4, maxWords: 6 });
  const words = 'one two three four five six seven eight nine'.split(' ');
  const out = [];
  for (let i = 1; i <= words.length; i++) out.push(...c.partial(words.slice(0, i).join(' ')));
  assert.deepStrictEqual(out, ['one two three four five six']);
});

test('directory: remembers a language per phone number on disk', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dir-')), 'sub', 'directory.json');
  const d = createDirectory({ file });
  assert.strictEqual(d.get('+91 99000 00002'), null);
  d.set('+91 99000 00002', 'kn-IN');
  assert.strictEqual(createDirectory({ file }).get('+919900000002'), 'kn-IN');
  d.remove('+919900000002');
  assert.strictEqual(createDirectory({ file }).get('+919900000002'), null);
  const mem = createDirectory({ file: '' }); // no file: kept in memory only
  mem.set('+1', 'hi-IN');
  assert.strictEqual(mem.get('+1'), 'hi-IN');
});

test('langs: Sarvam codes and detection by script', () => {
  assert.strictEqual(sarvamCode('kn'), 'kn-IN');
  assert.strictEqual(sarvamCode('or-IN'), 'od-IN');
  assert.strictEqual(detectByScript('ನಮಸ್ಕಾರ'), 'kn-IN');
  assert.strictEqual(detectByScript('नमस्ते'), 'hi-IN');
  assert.strictEqual(matchLang('kn-IN', ['hi-IN', 'kn-IN']), 'kn-IN');
  assert.strictEqual(matchLang('ta-IN', ['hi-IN', 'kn-IN']), null);
});

test('summary: numbers are copied exactly; SMS only when switched on', async () => {
  const conv = { id: 'c1', legs: [{ sid: 'A', role: 'A', lang: 'hi-IN', num: '+911' }, { sid: 'B', role: 'B', lang: 'kn-IN', num: '+912' }],
    lines: [{ role: 'B', lang: 'kn-IN', text: 'ಫ್ಲಾಟ್ 1204, ಒಟಿಪಿ 4821' }] };
  const text = await summarize(conv, 'hi-IN', createMockCompleter());
  assert.ok(text.includes('1204') && text.includes('4821'), text);
  const sms = [];
  const off = createSummarizer({ complete: createMockCompleter(), sendSms: async (to) => sms.push(to), enabled: true, sms: false, file: '', log: { log() {}, error() {} } });
  const recs = await off.onCallEnd(conv);
  assert.strictEqual(recs.length, 2);
  assert.strictEqual(sms.length, 0);
  const on = createSummarizer({ complete: createMockCompleter(), sendSms: async (to) => sms.push(to), enabled: true, sms: true, file: '', log: { log() {}, error() {} } });
  await on.onCallEnd(conv);
  assert.deepStrictEqual(sms.sort(), ['+911', '+912']);
});

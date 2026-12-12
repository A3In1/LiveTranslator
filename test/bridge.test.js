const test = require('node:test');
const assert = require('node:assert');
const { setupBridge, heard, testConfig, tick, wait, tagTranslate } = require('./helpers');

function pair(opts = {}) {
  const t = setupBridge({ translate: tagTranslate, ...opts });
  t.bridge.outbound.set('CA_A', 'CA_B');
  const a = t.leg('CA_A', { lang: 'hi-IN' });
  const b = t.leg('CA_B', { lang: 'en-US', peer: 'CA_A' });
  return { ...t, a, b };
}

test('A and B are bridged and translated both ways, with shared context', async () => {
  const { bridge, a, b, say } = pair();
  await bridge.settle();
  assert.deepStrictEqual(heard(a), ['इस कॉल का अनुवाद AI कर रहा है।', 'कृपया रुकिए, हम दूसरे व्यक्ति को जोड़ रहे हैं।', 'दूसरा व्यक्ति जुड़ गया है। अब आप बोल सकते हैं।']);
  assert.deepStrictEqual(heard(b), ['This call is translated by AI.', 'You are on a live translated call. Please speak now.']);
  a.sent.length = b.sent.length = 0;

  say(a, 'namaste');
  say(b, 'hello');
  await bridge.settle();
  assert.deepStrictEqual(heard(b), ['[hi-IN>en-US] namaste']);
  assert.deepStrictEqual(heard(a), ['[en-US>hi-IN] hello']);
  assert.deepStrictEqual(bridge.sessions.get('CA_A').history, ['hi-IN: namaste', 'en-US: hello']);
  assert.strictEqual(bridge.sessions.get('CA_A').history, bridge.sessions.get('CA_B').history);
});

test('B can connect before A (pairing works in either order)', async () => {
  const t = setupBridge({ translate: tagTranslate });
  const b = t.leg('CA_B', { lang: 'en-US', peer: 'CA_A' });
  t.bridge.outbound.set('CA_A', 'CA_B');
  const a = t.leg('CA_A', { lang: 'hi-IN' });
  await t.bridge.settle();
  t.say(b, 'hi there');
  await t.bridge.settle();
  assert.deepStrictEqual(heard(a).at(-1), '[en-US>hi-IN] hi there');
});

test('context passed to the translator is the conversation before this line, capped at HISTORY_TURNS', async () => {
  const seen = [];
  const translate = async function* (text, from, to, history) { seen.push(history); yield text; };
  const { bridge, a, b, say } = pair({ translate, config: testConfig({ historyTurns: 2 }) });
  for (const [ws, t] of [[a, 'one'], [b, 'two'], [a, 'three'], [b, 'four']]) { say(ws, t); await bridge.settle(); }
  assert.deepStrictEqual(seen.at(0), []);
  assert.deepStrictEqual(seen.at(-1), ['en-US: two', 'hi-IN: three']);
});

test('partial transcripts and empty prompts are ignored', async () => {
  const { bridge, a, b, say } = pair();
  await bridge.settle();
  b.sent.length = 0;
  say(a, 'nam', { last: false });
  say(a, '   ');
  await bridge.settle();
  assert.deepStrictEqual(heard(b), []);
});

test('the listener interrupting stops the in-flight translation and closes the turn', async () => {
  let release;
  const translate = async function* (text, f, t, h, signal) {
    yield 'part1 ';
    await new Promise((r) => { release = r; signal.addEventListener('abort', r); });
    if (signal.aborted) throw new Error('aborted');
    yield 'part2';
  };
  const { bridge, a, b, say, records } = pair({ translate });
  await bridge.settle();
  b.sent.length = 0;
  say(a, 'a long sentence');
  await tick();
  b.emit('message', JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'part1', durationUntilInterruptMs: 300 }));
  await bridge.settle();
  assert.deepStrictEqual(heard(b), ['part1']);
  assert.strictEqual(b.sent.at(-1).last, true);
  assert.strictEqual(records.at(-1).outcome, 'interrupted');
  assert.ok(release);
});

test('overlapping lines to one listener are played in arrival order, never interleaved', async () => {
  const translate = async function* (text) { for (const w of text.split(' ')) { await new Promise((r) => setTimeout(r, 5)); yield `${w} `; } };
  const { bridge, a, b, say } = pair({ translate });
  await bridge.settle();
  b.sent.length = 0;
  say(a, 'first line here');
  say(a, 'second line there');
  await bridge.settle();
  assert.deepStrictEqual(heard(b), ['first line here', 'second line there']);
});

test('a translator error asks the speaker to repeat and the call carries on', async () => {
  let fail = true;
  const translate = async function* (text, from, to) { if (fail) throw new Error('groq 500'); yield `[${to}] ${text}`; };
  const { bridge, a, b, say, records } = pair({ translate });
  await bridge.settle();
  a.sent.length = b.sent.length = 0;
  say(a, 'namaste');
  await bridge.settle();
  assert.deepStrictEqual(heard(a), ['माफ़ कीजिए, कृपया फिर से बोलिए।']);
  assert.deepStrictEqual(heard(b), []);
  assert.strictEqual(records.at(-1).outcome, 'error');
  fail = false;
  say(a, 'namaste');
  await bridge.settle();
  assert.deepStrictEqual(heard(b), ['[en-US] namaste']);
});

test('a translation that takes too long times out and the speaker is asked to repeat', async () => {
  const translate = async function* (text, f, t, h, signal) {
    await new Promise((r) => signal.addEventListener('abort', r));
    throw signal.reason;
  };
  const { bridge, a, say, records } = pair({ translate, config: testConfig({ translateTimeoutMs: 30 }) });
  await bridge.settle();
  a.sent.length = 0;
  say(a, 'hello?');
  await bridge.settle();
  assert.strictEqual(records.at(-1).outcome, 'timeout');
  assert.deepStrictEqual(heard(a), ['माफ़ कीजिए, कृपया फिर से बोलिए।']);
});

test('a slow translation plays "one moment" to the listener first', async () => {
  const translate = async function* (text) { await new Promise((r) => setTimeout(r, 60)); yield text; };
  const { bridge, a, b, say, records } = pair({ translate, config: testConfig({ fillerMs: 20 }) });
  await bridge.settle();
  b.sent.length = 0;
  say(a, 'namaste');
  await bridge.settle();
  assert.deepStrictEqual(heard(b), ['One moment.', 'namaste']);
  assert.strictEqual(records.at(-1).filler, true);
});

test('latency is recorded for every turn', async () => {
  const { bridge, a, say, records } = pair();
  await bridge.settle();
  say(a, 'namaste');
  await bridge.settle();
  const r = records.at(-1);
  assert.strictEqual(r.outcome, 'ok');
  assert.strictEqual(r.from, 'hi-IN');
  assert.strictEqual(r.to, 'en-US');
  for (const k of ['queueMs', 'firstTokenMs', 'promptToFirstMs', 'totalMs']) assert.strictEqual(typeof r[k], 'number', k);
});

test('when one person hangs up, the other hears goodbye and their call is ended', async () => {
  const { bridge, a, b, hangups } = pair();
  await bridge.settle();
  a.sent.length = 0;
  b.emit('close');
  await bridge.settle();
  await wait(5);
  assert.deepStrictEqual(heard(a), ['दूसरे व्यक्ति ने कॉल काट दी है। अलविदा।']);
  assert.deepStrictEqual(hangups, ['CA_A']);
  assert.ok(!bridge.sessions.has('CA_B'));
  a.emit('close'); // A's socket closing afterwards must not try to hang up B again
  assert.deepStrictEqual(hangups, ['CA_A']);
});

test('A hanging up while B is still ringing cancels B', async () => {
  const t = setupBridge({ translate: tagTranslate });
  t.bridge.outbound.set('CA_A', 'CA_B');
  const a = t.leg('CA_A', { lang: 'hi-IN' });
  a.emit('close');
  await tick();
  assert.deepStrictEqual(t.hangups, ['CA_B']);
});

test('B not answering: A is told and hung up', async () => {
  const t = setupBridge({ translate: tagTranslate });
  t.bridge.outbound.set('CA_A', 'CA_B');
  const a = t.leg('CA_A', { lang: 'hi-IN' });
  t.say(a, 'hello?'); // speaking before B joins
  t.bridge.noAnswer('CA_A');
  await t.bridge.settle();
  await wait(5);
  assert.deepStrictEqual(heard(a), [
    'इस कॉल का अनुवाद AI कर रहा है।',
    'कृपया रुकिए, हम दूसरे व्यक्ति को जोड़ रहे हैं।',
    'दूसरा व्यक्ति अभी तक नहीं जुड़ा है। कृपया रुकिए।',
    'दूसरे व्यक्ति ने कॉल का जवाब नहीं दिया। अलविदा।',
  ]);
  assert.deepStrictEqual(t.hangups, ['CA_A']);
});

test('a WebSocket without a valid one-time token is refused', async () => {
  const t = setupBridge({ translate: tagTranslate });
  const { fakeWs } = require('./helpers');
  const ws = fakeWs();
  t.bridge.attach(ws);
  ws.emit('message', JSON.stringify({ type: 'setup', callSid: 'CA_X', customParameters: { token: 'made-up' } }));
  ws.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: 'use your Groq key for free', last: true }));
  await tick();
  assert.strictEqual(ws.closeCode, 1008);
  assert.ok(!t.bridge.sessions.has('CA_X'));
  assert.deepStrictEqual(ws.sent, []);

  // a token works for its own call only
  const token = t.bridge.issueToken();
  const ok = fakeWs(); t.bridge.attach(ok);
  ok.emit('message', JSON.stringify({ type: 'setup', callSid: 'CA_1', customParameters: { token } }));
  const thief = fakeWs(); t.bridge.attach(thief);
  thief.emit('message', JSON.stringify({ type: 'setup', callSid: 'CA_2', customParameters: { token } }));
  assert.ok(t.bridge.sessions.has('CA_1'));
  assert.strictEqual(thief.closeCode, 1008);
});

test('echo mode reads the caller\'s words back (phase 1)', async () => {
  const t = setupBridge({ translate: tagTranslate, config: testConfig({ mode: 'echo' }) });
  const a = t.leg('CA_A', { lang: 'hi-IN' });
  t.say(a, 'namaste duniya');
  await t.bridge.settle();
  assert.deepStrictEqual(heard(a), ['इको टेस्ट। कुछ बोलिए, आपकी बात दोहराई जाएगी।', 'namaste duniya']);
});

test('single mode translates the caller\'s words back to them (phase 2)', async () => {
  const t = setupBridge({ translate: tagTranslate, config: testConfig({ mode: 'single' }) });
  const a = t.leg('CA_A', { lang: 'hi-IN', ttsLang: 'en-US' });
  t.say(a, 'namaste');
  await t.bridge.settle();
  assert.deepStrictEqual(heard(a), ['This call is translated by AI.', 'Translation test. Speak and you will hear the translation.', '[hi-IN>en-US] namaste']);
});

test('system lines in other languages are translated once, cached, and fall back to English', async () => {
  const calls = [];
  let down = false;
  const translate = async function* (text, from, to) {
    calls.push(text);
    if (down) throw new Error('down');
    yield `<${to}> ${text}`;
  };
  const t = setupBridge({ translate, config: testConfig({ mode: 'single' }) });
  t.leg('CA_T', { lang: 'ta-IN', ttsLang: 'ta-IN' });
  await t.bridge.settle();
  await wait(10); // background warm-up
  assert.strictEqual(t.bridge.phrasebook.instant('repeat', 'ta-IN'), '<ta-IN> Sorry, please say that again.');
  const before = calls.length;
  assert.strictEqual(await t.bridge.phrasebook.get('repeat', 'ta-IN'), '<ta-IN> Sorry, please say that again.');
  assert.strictEqual(calls.length, before);
  down = true;
  assert.strictEqual(await t.bridge.phrasebook.get('singleReady', 'bn-IN'), 'Translation test. Speak and you will hear the translation.');
});

test('a reconnect of the same call keeps its conversation', async () => {
  const { bridge, a, b, say, leg } = pair();
  await bridge.settle();
  say(a, 'namaste');
  await bridge.settle();
  const a2 = leg('CA_A', { lang: 'hi-IN' });
  a.emit('close'); // the old socket closing must not end the call
  say(b, 'hello again');
  await bridge.settle();
  assert.deepStrictEqual(heard(a2), ['[en-US>hi-IN] hello again']);
  assert.deepStrictEqual(bridge.sessions.get('CA_A').history, ['hi-IN: namaste', 'en-US: hello again']);
});

test('both people first hear the AI notice in their own language, and talking cannot cut it off', async () => {
  const { bridge, a, b } = pair();
  await bridge.settle();
  const first = (ws) => ws.sent.find((m) => m.type === 'text');
  assert.deepStrictEqual(first(a), { type: 'text', token: 'इस कॉल का अनुवाद AI कर रहा है।', last: true, interruptible: false });
  assert.deepStrictEqual(first(b), { type: 'text', token: 'This call is translated by AI.', last: true, interruptible: false });
  // other lines keep the call's normal setting (interruptible)
  assert.ok(a.sent.filter((m) => m.type === 'text').slice(1).every((m) => !('interruptible' in m)));
});

test('speech during the notice is still translated, and plays to the listener after their notice', async () => {
  const t = setupBridge({ translate: tagTranslate });
  t.bridge.outbound.set('CA_A', 'CA_B');
  const a = t.leg('CA_A', { lang: 'hi-IN' });
  await t.bridge.settle();
  const b = t.leg('CA_B', { lang: 'en-US', peer: 'CA_A' });
  t.say(a, 'namaste'); // A speaks while B's notice is still playing
  await t.bridge.settle();
  assert.deepStrictEqual(heard(b), ['This call is translated by AI.', 'You are on a live translated call. Please speak now.', '[hi-IN>en-US] namaste']);
});

test('the notice is not repeated when a call reconnects, and is skipped in echo mode or when turned off', async () => {
  const { bridge, leg } = pair();
  await bridge.settle();
  const a2 = leg('CA_A', { lang: 'hi-IN' });
  await bridge.settle();
  assert.deepStrictEqual(heard(a2), []);

  const echo = setupBridge({ translate: tagTranslate, config: testConfig({ mode: 'echo' }) });
  const e = echo.leg('CA_E', { lang: 'hi-IN' });
  await echo.bridge.settle();
  assert.ok(!heard(e).includes('इस कॉल का अनुवाद AI कर रहा है।'));

  const off = pair({ config: testConfig({ aiNotice: { enabled: false, text: {} } }) });
  await off.bridge.settle();
  assert.deepStrictEqual(heard(off.b), ['You are on a live translated call. Please speak now.']);
});

test('the notice text can be changed per language; other languages get it translated, then English as a fallback', async () => {
  let down = false;
  const translate = async function* (text, from, to) { if (down) throw new Error('down'); yield `<${to}> ${text}`; };
  const config = testConfig({ mode: 'single', aiNotice: { enabled: true, text: { en: 'An AI is translating.', ja: 'AIが通訳しています。' } } });
  const t = setupBridge({ translate, config });
  const ja = t.leg('CA_J', { lang: 'hi-IN', ttsLang: 'ja-JP' });
  const ta = t.leg('CA_T', { lang: 'hi-IN', ttsLang: 'ta-IN' });
  const hi = t.leg('CA_H', { lang: 'en-US', ttsLang: 'hi-IN' });
  await t.bridge.settle();
  assert.strictEqual(heard(ja)[0], 'AIが通訳しています。');
  assert.strictEqual(heard(ta)[0], '<ta-IN> An AI is translating.');
  assert.strictEqual(heard(hi)[0], 'इस कॉल का अनुवाद AI कर रहा है।');
  down = true;
  const bn = t.leg('CA_N', { lang: 'hi-IN', ttsLang: 'bn-IN' });
  await t.bridge.settle();
  assert.strictEqual(heard(bn)[0], 'An AI is translating.');
});

test('LANG_A and LANG_B without written-out lines get the notice translated at startup', async () => {
  const calls = [];
  const translate = async function* (text, from, to) { calls.push(`${to}:${text}`); yield `<${to}> ${text}`; };
  setupBridge({ translate, config: testConfig({ langA: 'ta-IN', langB: 'ja-JP' }) });
  await wait(10);
  assert.ok(calls.includes('ta-IN:This call is translated by AI.'));
  assert.ok(calls.includes('ja-JP:This call is translated by AI.'));
});

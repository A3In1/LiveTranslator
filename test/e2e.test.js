// Full flow over real HTTP and WebSockets: Twilio webhook → TwiML → two fake phones → translation → hang-up.
const test = require('node:test');
const assert = require('node:assert');
const { startHarness } = require('../sim/harness');
const { createMockTranslator } = require('../src/translator');
const { testConfig, quiet, wait } = require('./helpers');

test('end to end: a two-person call, interruption and hang-up over real sockets', async () => {
  const records = [];
  const h = await startHarness({
    config: testConfig(), translate: createMockTranslator({ delayMs: 5 }), log: quiet, latency: { record: (e) => records.push(e) },
  });
  try {
    const { a, b } = await h.callIn('CA_E2E');
    await a.waitHeard(2);
    assert.deepStrictEqual(a.heard, ['इस कॉल का अनुवाद AI कर रहा है।', 'कृपया रुकिए, हम दूसरे व्यक्ति को जोड़ रहे हैं।']);
    await b.connect();
    await Promise.all([a.waitHeard(3), b.waitHeard(2)]);
    assert.strictEqual(b.heard[0], 'This call is translated by AI.');

    a.say('नमस्ते');
    await b.waitHeard(3);
    assert.strictEqual(b.heard[2], '[hi-IN→en-US] नमस्ते');
    b.say('Hello, how are you?');
    await a.waitHeard(4);
    assert.strictEqual(a.heard[3], '[en-US→hi-IN] Hello, how are you?');

    // A talks over a long translation that is playing to A
    b.say('one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen');
    await new Promise((r) => a.once('token', r));
    a.interrupt();
    await a.waitHeard(5);
    assert.ok(a.heard[4].length < 60, `should be cut short: ${a.heard[4]}`);
    await h.bridge.settle();
    assert.strictEqual(records.at(-1).outcome, 'interrupted');

    b.hangUp();
    await a.waitHeard(6);
    assert.strictEqual(a.heard[5], 'दूसरे व्यक्ति ने कॉल काट दी है। अलविदा।');
    await wait(20);
    assert.deepStrictEqual(h.twilioClient.updates.map((u) => u.sid), ['CA_E2E']);
  } finally { await h.stop(); }
});

test('end to end: a stranger connecting to /ws directly is refused', async () => {
  const WebSocket = require('ws');
  const h = await startHarness({ config: testConfig(), translate: createMockTranslator({ delayMs: 0 }), log: quiet });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws`);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA_EVIL', customParameters: { lang: 'hi-IN' } }));
    const code = await new Promise((r) => ws.on('close', r));
    assert.strictEqual(code, 1008);
  } finally { await h.stop(); }
});

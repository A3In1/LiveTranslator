const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { attach, sessions, outbound, deps, relayTwiml } = require('./server');

function fakeCall() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.sent = [];
  ws.send = (m) => ws.sent.push(JSON.parse(m));
  attach(ws);
  return ws;
}
const spoken = (ws) => ws.sent.map((m) => m.token).join('');
const settle = () => Promise.all([...sessions.values()].map((s) => s.queue));

test('A and B are bridged and translated both ways', async () => {
  deps.translate = async function* (text, from, to) { yield `[${from}>${to}] `; yield text; };
  outbound.set('CA_A', 'CA_B');
  const a = fakeCall();
  const b = fakeCall();
  a.emit('message', JSON.stringify({ type: 'setup', callSid: 'CA_A', customParameters: { lang: 'hi-IN' } }));
  b.emit('message', JSON.stringify({ type: 'setup', callSid: 'CA_B', customParameters: { lang: 'en-US', peer: 'CA_A' } }));
  await settle();
  a.sent.length = b.sent.length = 0;

  a.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: 'namaste' }));
  b.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: 'hello' }));
  await settle();
  assert.strictEqual(spoken(b), '[hi-IN>en-US] namaste');
  assert.strictEqual(spoken(a), '[en-US>hi-IN] hello');
  assert.deepStrictEqual(sessions.get('CA_A').history, ['hi-IN: namaste', 'en-US: hello']);

  // listener interrupts: the in-flight translation stops and the turn is closed
  deps.translate = async function* (text, from, to, h, signal) {
    yield 'part1 ';
    await new Promise((r) => signal.addEventListener('abort', r));
    throw new Error('aborted');
  };
  b.sent.length = 0;
  a.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: 'long sentence' }));
  await new Promise((r) => setImmediate(r));
  b.emit('message', JSON.stringify({ type: 'interrupt' }));
  await settle();
  assert.strictEqual(spoken(b), 'part1 ');
  assert.strictEqual(b.sent.at(-1).last, true);

  a.emit('close');
  assert.ok(!sessions.has('CA_A'));
});

test('TwiML carries language and peer for ConversationRelay', () => {
  const xml = relayTwiml('ta-IN', undefined, { peer: 'CA_A' });
  assert.match(xml, /<ConversationRelay [^>]*language="ta-IN"/);
  assert.match(xml, /<Parameter name="peer" value="CA_A"\/>/);
});

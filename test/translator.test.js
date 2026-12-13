const test = require('node:test');
const assert = require('node:assert');
const { createGroqTranslator, createMockTranslator } = require('../src/translator');

function fakeGroq(chunks) {
  const calls = [];
  return {
    calls,
    chat: { completions: { create: async (body, opts) => {
      calls.push({ body, opts });
      return (async function* () { for (const c of chunks) yield { choices: [{ delta: c }] }; })();
    } } },
  };
}

async function collect(gen) { let s = ''; for await (const t of gen) s += t; return s; }

test('Groq translator streams content, keeps tone instructions and passes context and the abort signal', async () => {
  const client = fakeGroq([{ content: 'Hello, ' }, { reasoning: 'hidden' }, { content: 'how are you?' }, {}]);
  const translate = createGroqTranslator({ model: 'openai/gpt-oss-120b', client });
  const ac = new AbortController();
  const out = await collect(translate('नमस्ते, आप कैसे हैं?', 'hi-IN', 'en-US', ['en-US: hi'], ac.signal));
  assert.strictEqual(out, 'Hello, how are you?');
  const { body, opts } = client.calls[0];
  assert.strictEqual(body.stream, true);
  assert.strictEqual(body.model, 'openai/gpt-oss-120b');
  assert.strictEqual(body.reasoning_effort, 'low');
  assert.strictEqual(body.include_reasoning, false);
  assert.match(body.messages[0].content, /from hi-IN into en-US/);
  assert.match(body.messages[0].content, /politeness/);
  assert.match(body.messages[1].content, /Recent conversation[\s\S]*en-US: hi[\s\S]*Translate this:\nनमस्ते/);
  assert.strictEqual(opts.signal, ac.signal);
});

test('reasoning settings are only sent to models that take them', async () => {
  const client = fakeGroq([{ content: 'ok' }]);
  await collect(createGroqTranslator({ model: 'llama-3.1-8b-instant', client })('x', 'en-US', 'hi-IN', []));
  assert.ok(!('reasoning_effort' in client.calls[0].body));
  assert.ok(!client.calls[0].body.messages[1].content.includes('Recent conversation'));
});

test('mock translator streams word by word and stops on abort', async () => {
  const t = createMockTranslator({ delayMs: 1 });
  assert.strictEqual(await collect(t('a b c', 'hi-IN', 'en-US', [])), '[hi-IN→en-US] a b c');
  const ac = new AbortController();
  const gen = t('one two three four', 'hi-IN', 'en-US', [], ac.signal);
  await gen.next();
  ac.abort();
  await assert.rejects(gen.next());
});

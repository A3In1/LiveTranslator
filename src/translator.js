// Translators are async generators: translate(text, fromLang, toLang, history, signal) yields text chunks.
const { lazyGroqClient, modelOptions } = require('./groq');
const { sleep } = require('./util');

const SYSTEM = (from, to) => `You are a live phone interpreter. Translate what the speaker says from ${from} into ${to}.
Keep the tone, emotion, politeness level and intent (e.g. formal "aap" vs informal "tu"). Translate idioms by meaning, not word for word.
The input is a speech-to-text transcript: it may have recognition errors or code-mixing (e.g. Hinglish). Infer what was meant.
If the speaker is already speaking ${to}, repeat it as is.
Output ONLY the translation as natural spoken ${to}, in that language's native script. No quotes, notes or explanations.
Tokens like [#1] stand for exact numbers: copy each one unchanged into the translation, in the right place.
Keep names, brand names, shop names, places and landmarks as they are (in the target script); never translate their meaning.`;

function buildMessages(text, from, to, history) {
  const context = history.length
    ? `Recent conversation (context only, do not translate):\n${history.join('\n')}\n\n`
    : '';
  return [
    { role: 'system', content: SYSTEM(from, to) },
    { role: 'user', content: `${context}Translate this:\n${text}` },
  ];
}

// Streaming translation with Groq. `client` can be injected for tests.
function createGroqTranslator({ apiKey, model, reasoningEffort = 'low', client } = {}) {
  const groq = lazyGroqClient(apiKey, client);
  return async function* groqTranslate(text, from, to, history = [], signal) {
    const body = {
      model,
      stream: true,
      temperature: 0.3,
      messages: buildMessages(text, from, to, history),
      ...modelOptions(model, reasoningEffort),
    };
    const stream = await groq().chat.completions.create(body, { signal });
    for await (const chunk of stream) {
      const t = chunk.choices?.[0]?.delta?.content;
      if (t) yield t;
    }
  };
}

// Offline stand-in: tags the text with the language pair and streams it word by word.
function createMockTranslator({ delayMs = 30 } = {}) {
  return async function* mockTranslate(text, from, to, history, signal) {
    const words = `[${from}→${to}] ${text}`.split(/(?<= )/);
    for (const w of words) {
      if (delayMs) await sleep(delayMs, signal);
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      yield w;
    }
  };
}

module.exports = { createGroqTranslator, createMockTranslator };

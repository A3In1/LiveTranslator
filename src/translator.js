// Translators are async generators: translate(text, fromLang, toLang, history, signal) yields text chunks.
const { lazyGroqClient, modelOptions } = require('./groq');
const { sleep } = require('./util');
const { fromGroq } = require('./costs');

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
// opts.onUsage({ promptTokens, completionTokens } | null) is called once per request, for cost
// tracking; null when the stream ended before Groq sent its usage (its last chunk carries it).
function createGroqTranslator({ apiKey, model, reasoningEffort = 'low', client } = {}) {
  const groq = lazyGroqClient(apiKey, client);
  return async function* groqTranslate(text, from, to, history = [], signal, { onUsage } = {}) {
    const body = {
      model,
      stream: true,
      temperature: 0.3,
      messages: buildMessages(text, from, to, history),
      ...modelOptions(model, reasoningEffort),
    };
    let usage = null;
    try {
      const stream = await groq().chat.completions.create(body, { signal });
      for await (const chunk of stream) {
        usage = chunk.x_groq?.usage ?? chunk.usage ?? usage;
        const t = chunk.choices?.[0]?.delta?.content;
        if (t) yield t;
      }
    } finally { onUsage?.(fromGroq(usage)); }
  };
}

// Offline stand-in: tags the text with the language pair and streams it word by word.
// It reports made-up token counts (about 4 characters a token) so cost tracking can be tested.
function createMockTranslator({ delayMs = 30 } = {}) {
  return async function* mockTranslate(text, from, to, history = [], signal, { onUsage } = {}) {
    const out = `[${from}→${to}] ${text}`;
    const words = out.split(/(?<= )/);
    for (const w of words) {
      if (delayMs) await sleep(delayMs, signal);
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      yield w;
    }
    onUsage?.(mockUsage([...(history || []), text].join('\n'), out));
  };
}

const mockUsage = (input, output) => ({ promptTokens: 150 + Math.ceil(input.length / 4), completionTokens: Math.ceil(output.length / 4) });

module.exports = { createGroqTranslator, createMockTranslator, mockUsage };

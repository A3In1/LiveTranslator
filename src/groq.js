// Shared bits of the Groq chat API, used by the translator and the after-call summary.

// Returns a function that makes the Groq client on first use (so tests and the simulator, which
// inject a client or never call Groq, don't need the SDK to start).
function lazyGroqClient(apiKey, client) {
  let groq = client;
  return () => {
    if (!groq) {
      const Groq = require('groq-sdk');
      groq = new Groq({ apiKey, maxRetries: 1 });
    }
    return groq;
  };
}

// gpt-oss models think before answering; keep that short so answers come quickly.
function modelOptions(model, reasoningEffort = 'low') {
  return /^openai\/gpt-oss/.test(model) ? { reasoning_effort: reasoningEffort, include_reasoning: false } : {};
}

module.exports = { lazyGroqClient, modelOptions };

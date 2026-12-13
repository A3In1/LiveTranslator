// Reads settings from environment variables (see .env.example).
const MODES = ['echo', 'single', 'bridge'];

function num(v, dflt) {
  const n = Number(v);
  return v === undefined || v === '' || Number.isNaN(n) ? dflt : n;
}

const OFF = ['off', 'false', '0', 'no'];

// AI_NOTICE_TEXT_EN=..., AI_NOTICE_TEXT_HI=... -> { en: '...', hi: '...' }
function noticeTexts(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    const m = k.match(/^AI_NOTICE_TEXT_([A-Za-z]{2,3})$/);
    if (m && v && v.trim()) out[m[1].toLowerCase()] = v.trim();
  }
  return out;
}

function loadConfig(env = process.env) {
  const mode = (env.MODE || 'bridge').toLowerCase();
  if (!MODES.includes(mode)) throw new Error(`MODE must be one of ${MODES.join(', ')} (got "${env.MODE}")`);
  return {
    mode,
    port: num(env.PORT, 3000),
    publicHost: env.PUBLIC_HOST || '',
    twilio: {
      accountSid: env.TWILIO_ACCOUNT_SID || '',
      authToken: env.TWILIO_AUTH_TOKEN || '',
      number: env.TWILIO_NUMBER || '',
    },
    groq: {
      apiKey: env.GROQ_API_KEY || '',
      model: env.GROQ_MODEL || 'openai/gpt-oss-120b',
      reasoningEffort: env.GROQ_REASONING_EFFORT || 'low',
    },
    bNumber: env.B_NUMBER || '',
    langA: env.LANG_A || 'hi-IN',
    langB: env.LANG_B || 'en-US',
    voiceA: env.VOICE_A || '',
    voiceB: env.VOICE_B || '',
    // Empty = let Twilio pick its tuned default provider/voice/model for each language.
    sttProvider: env.STT_PROVIDER || '',
    ttsProvider: env.TTS_PROVIDER || '',
    speechModel: env.SPEECH_MODEL || '',
    // Short line at the start of each call telling both people an AI translates it.
    aiNotice: {
      enabled: !OFF.includes(String(env.AI_NOTICE ?? 'on').trim().toLowerCase()),
      text: noticeTexts(env),
    },
    historyTurns: num(env.HISTORY_TURNS, 6),
    fillerMs: num(env.FILLER_MS, 1500), // play "one moment" if no translation after this long (0 = off)
    translateTimeoutMs: num(env.TRANSLATE_TIMEOUT_MS, 8000),
    bRingTimeoutSec: num(env.B_RING_TIMEOUT, 30),
    goodbyeMs: num(env.GOODBYE_MS, 4000), // time to let a goodbye message play before hanging up
    tokenTtlMs: num(env.TOKEN_TTL_MS, 10 * 60 * 1000),
    latencyLog: env.LATENCY_LOG === undefined ? 'logs/latency.jsonl' : env.LATENCY_LOG, // '' = off
  };
}

// Settings each mode needs before it can take a real phone call.
function missingForPhone(cfg) {
  const need = {
    TWILIO_ACCOUNT_SID: cfg.twilio.accountSid,
    TWILIO_AUTH_TOKEN: cfg.twilio.authToken,
    PUBLIC_HOST: cfg.publicHost,
  };
  if (cfg.mode !== 'echo') need.GROQ_API_KEY = cfg.groq.apiKey;
  if (cfg.mode === 'bridge') Object.assign(need, { TWILIO_NUMBER: cfg.twilio.number, B_NUMBER: cfg.bNumber });
  return Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
}

module.exports = { loadConfig, missingForPhone, MODES };

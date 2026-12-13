// Reads settings from environment variables (see .env.example).
const MODES = ['echo', 'single', 'bridge'];
// relay  = Twilio ConversationRelay does speech in and out (the first build, and the fallback)
// stream = Twilio Media Streams; Sarvam hears and speaks, Groq translates clause by clause
const PIPELINES = ['relay', 'stream'];

function num(v, dflt) {
  const n = Number(v);
  return v === undefined || v === '' || Number.isNaN(n) ? dflt : n;
}

const OFF = ['off', 'false', '0', 'no'];
const on = (v, dflt = true) => (v === undefined || String(v).trim() === '' ? dflt : !OFF.includes(String(v).trim().toLowerCase()));
const list = (v, dflt) => (v && v.trim() ? v.split(',').map((x) => x.trim()).filter(Boolean) : dflt);

// SARVAM_VOICE_KN=chetan_kn_conversation -> { kn: 'chetan_kn_conversation' }
function voices(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    const m = k.match(/^SARVAM_VOICE_([A-Za-z]{2,3})$/);
    if (m && v && v.trim()) out[m[1].toLowerCase()] = v.trim();
  }
  return out;
}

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
  const pipeline = (env.PIPELINE || 'relay').toLowerCase();
  if (!PIPELINES.includes(pipeline)) throw new Error(`PIPELINE must be one of ${PIPELINES.join(', ')} (got "${env.PIPELINE}")`);
  return {
    mode,
    pipeline,
    port: num(env.PORT, 3000),
    publicHost: env.PUBLIC_HOST || '',
    twilio: {
      accountSid: env.TWILIO_ACCOUNT_SID || '',
      authToken: env.TWILIO_AUTH_TOKEN || '',
      number: env.TWILIO_NUMBER || '',
    },
    groq: {
      apiKey: env.GROQ_API_KEY || '',
      // The streaming pipeline translates short clauses, where the smaller model's speed matters more.
      model: env.GROQ_MODEL || (pipeline === 'stream' ? 'openai/gpt-oss-20b' : 'openai/gpt-oss-120b'),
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
    // Numbers (flat numbers, OTPs, phone numbers) are kept out of the translator and put back exactly.
    guard: on(env.GUARD),
    // Phone number -> language, remembered between calls (holds phone numbers: keep it out of git).
    directoryFile: env.DIRECTORY_FILE === undefined ? 'data/directory.json' : env.DIRECTORY_FILE,
    summary: {
      enabled: on(env.SUMMARY),
      sms: on(env.SMS_SUMMARY, false), // off until you turn it on: it texts both people
      file: env.SUMMARY_LOG === undefined ? 'logs/summaries.jsonl' : env.SUMMARY_LOG,
    },
    sarvam: {
      apiKey: env.SARVAM_API_KEY || '',
      sttModel: env.SARVAM_STT_MODEL || 'saaras:v4',
      sttStreamType: env.SARVAM_STT_STREAM || 'fast',
      sttMode: env.SARVAM_STT_MODE || 'transcribe',
      silenceMs: num(env.SARVAM_SILENCE_MS, 500),
      ttsModel: env.SARVAM_TTS_MODEL || 'bulbul:v4-flash',
      pace: num(env.SARVAM_PACE, 1.0),
      voices: voices(env),
    },
    stream: {
      clauses: on(env.CLAUSES), // translate clause by clause while the person is still talking
      clauseMinWords: num(env.CLAUSE_MIN_WORDS, 4),
      bargeIn: on(env.BARGE_IN), // talking over a translation stops it
      detect: on(env.LANG_DETECT), // an unknown number's language is detected from their first words
      detectLangs: list(env.DETECT_LANGS, ['hi-IN', 'kn-IN', 'en-IN']),
      vadThreshold: num(env.VAD_THRESHOLD, 400), // loudness that counts as voice, for the delay log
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
  if (cfg.pipeline === 'stream') need.SARVAM_API_KEY = cfg.sarvam.apiKey;
  if (cfg.mode === 'bridge') Object.assign(need, { TWILIO_NUMBER: cfg.twilio.number, B_NUMBER: cfg.bNumber });
  return Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
}

module.exports = { loadConfig, missingForPhone, MODES, PIPELINES };

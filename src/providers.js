// Builds the pieces a call needs from the config: translator, speech in and out, language memory
// and the after-call summary. Real providers when their keys are set, offline stand-ins when not
// (the simulator), or an error when a phone call can't work without them (server.js).
const { createGroqTranslator, createMockTranslator } = require('./translator');
const { createSarvamStt } = require('./stt/sarvam');
const { createMockStt } = require('./stt/mock');
const { createSarvamTts } = require('./tts/sarvam');
const { createMockTts } = require('./tts/mock');
const { createDirectory } = require('./directory');
const { createSummarizer, createGroqCompleter, createMockCompleter } = require('./summary');

function createProviders(config, { allowMocks = false, forceMock = false, twilioClient, log = console, mockOpts = {}, onSummary } = {}) {
  const groq = !forceMock && !!config.groq.apiKey;
  const sarvam = !forceMock && !!config.sarvam.apiKey;
  const mock = (what) => {
    if (!allowMocks) throw new Error(`${what} is not set`);
  };

  let translate;
  if (groq) translate = createGroqTranslator(config.groq);
  else if (allowMocks) translate = createMockTranslator({ delayMs: mockOpts.translateDelayMs ?? 40 });
  else translate = async function* noTranslator() { throw new Error('GROQ_API_KEY is not set'); }; // echo mode needs none

  let stt = null;
  let tts = null;
  if (config.pipeline === 'stream') {
    if (sarvam) {
      stt = createSarvamStt({
        apiKey: config.sarvam.apiKey, model: config.sarvam.sttModel, streamType: config.sarvam.sttStreamType,
        mode: config.sarvam.sttMode, silenceMs: config.sarvam.silenceMs, log,
      });
      tts = createSarvamTts({ apiKey: config.sarvam.apiKey, model: config.sarvam.ttsModel, voices: config.sarvam.voices, pace: config.sarvam.pace, log });
    } else {
      mock('SARVAM_API_KEY');
      stt = createMockStt({ silenceMs: config.sarvam.silenceMs, ...mockOpts.stt });
      tts = createMockTts(mockOpts.tts);
    }
  }

  const directory = createDirectory({ file: config.directoryFile, key: config.directoryKey, days: config.directoryDays, log });
  const complete = groq ? createGroqCompleter(config.groq) : createMockCompleter();
  const sendSms = twilioClient?.messages
    ? (to, body) => twilioClient.messages.create({ to, from: config.twilio.number, body })
    : null;
  const summarizer = createSummarizer({
    complete, sendSms, enabled: config.summary.enabled && (groq || allowMocks), sms: config.summary.sms,
    file: config.summary.file, log, onSummary, logText: config.logTranscripts,
  });

  return {
    translate, stt, tts, directory, summarizer,
    names: {
      translate: groq ? `Groq (${config.groq.model})` : 'mock translator',
      stt: stt?.name ?? 'Twilio ConversationRelay',
      tts: tts?.name ?? 'Twilio ConversationRelay',
    },
    real: { groq, sarvam },
  };
}

module.exports = { createProviders };

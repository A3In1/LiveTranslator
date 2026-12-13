// TwiML that connects a call leg to our WebSocket through ConversationRelay.
const twilio = require('twilio');

// opts: { lang (speech-to-text), ttsLang (text-to-speech, defaults to lang), voice, params }
function relayTwiml(config, { lang, ttsLang, voice, params = {} }) {
  const r = new twilio.twiml.VoiceResponse();
  const tts = ttsLang || lang;
  const attrs = {
    url: `wss://${config.publicHost}/ws`,
    transcriptionLanguage: lang,
    ttsLanguage: tts,
    interruptible: 'any',
    ...(config.sttProvider && { transcriptionProvider: config.sttProvider }),
    ...(config.ttsProvider && { ttsProvider: config.ttsProvider }),
    ...(config.speechModel && { speechModel: config.speechModel }),
    ...(voice && { voice }),
  };
  const cr = r.connect().conversationRelay(attrs);
  for (const [name, value] of Object.entries({ lang, ttsLang: tts, ...params })) {
    if (value !== undefined && value !== '') cr.parameter({ name, value: String(value) });
  }
  return r.toString();
}

// TwiML that connects a call leg to our /media WebSocket as a two-way Media Stream.
// Twilio sends the caller's audio and plays whatever audio we send back.
function streamTwiml(config, { params = {} }) {
  const r = new twilio.twiml.VoiceResponse();
  const st = r.connect().stream({ url: `wss://${config.publicHost}/media` });
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') st.parameter({ name, value: String(value) });
  }
  return r.toString();
}

function sayTwiml(text) {
  const r = new twilio.twiml.VoiceResponse();
  r.say(text);
  r.hangup();
  return r.toString();
}

module.exports = { relayTwiml, streamTwiml, sayTwiml };

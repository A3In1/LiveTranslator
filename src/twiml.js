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

function sayTwiml(text) {
  const r = new twilio.twiml.VoiceResponse();
  r.say(text);
  r.hangup();
  return r.toString();
}

module.exports = { relayTwiml, sayTwiml };

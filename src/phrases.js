// Fixed lines the system says on its own. English, Hindi and Kannada are written out so they play
// instantly and still work if the translator is down. Other languages are translated
// once from English and cached; English is the fallback.
const PHRASES = {
  en: {
    aiNotice: 'This call is translated by AI.',
    waitForPeer: 'Please wait while we connect the other person.',
    onCall: 'You are on a live translated call. Please speak now.',
    peerJoined: 'The other person has joined. You can speak now.',
    peerNotJoined: 'The other person has not joined yet. Please wait.',
    peerNoAnswer: 'The other person did not answer. Goodbye.',
    peerLeft: 'The other person has hung up. Goodbye.',
    repeat: 'Sorry, please say that again.',
    oneMoment: 'One moment.',
    echoReady: 'Echo test. Say something and you will hear it read back.',
    singleReady: 'Translation test. Speak and you will hear the translation.',
  },
  hi: {
    aiNotice: 'इस कॉल का अनुवाद AI कर रहा है।',
    waitForPeer: 'कृपया रुकिए, हम दूसरे व्यक्ति को जोड़ रहे हैं।',
    onCall: 'आप एक लाइव अनुवाद कॉल पर हैं। कृपया अब बोलिए।',
    peerJoined: 'दूसरा व्यक्ति जुड़ गया है। अब आप बोल सकते हैं।',
    peerNotJoined: 'दूसरा व्यक्ति अभी तक नहीं जुड़ा है। कृपया रुकिए।',
    peerNoAnswer: 'दूसरे व्यक्ति ने कॉल का जवाब नहीं दिया। अलविदा।',
    peerLeft: 'दूसरे व्यक्ति ने कॉल काट दी है। अलविदा।',
    repeat: 'माफ़ कीजिए, कृपया फिर से बोलिए।',
    oneMoment: 'एक पल।',
    echoReady: 'इको टेस्ट। कुछ बोलिए, आपकी बात दोहराई जाएगी।',
    singleReady: 'अनुवाद टेस्ट। बोलिए, आपको अनुवाद सुनाई देगा।',
  },
  // Kannada: written for this project; worth a check by a native speaker before a public demo.
  kn: {
    aiNotice: 'ಈ ಕರೆಯನ್ನು AI ಅನುವಾದಿಸುತ್ತಿದೆ.',
    waitForPeer: 'ದಯವಿಟ್ಟು ಕಾಯಿರಿ, ಇನ್ನೊಬ್ಬರನ್ನು ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇವೆ.',
    onCall: 'ನೀವು ಲೈವ್ ಅನುವಾದ ಕರೆಯಲ್ಲಿದ್ದೀರಿ. ಈಗ ಮಾತನಾಡಿ.',
    peerJoined: 'ಇನ್ನೊಬ್ಬರು ಕರೆಗೆ ಸೇರಿದ್ದಾರೆ. ಈಗ ನೀವು ಮಾತನಾಡಬಹುದು.',
    peerNotJoined: 'ಇನ್ನೊಬ್ಬರು ಇನ್ನೂ ಸೇರಿಲ್ಲ. ದಯವಿಟ್ಟು ಕಾಯಿರಿ.',
    peerNoAnswer: 'ಇನ್ನೊಬ್ಬರು ಕರೆ ಸ್ವೀಕರಿಸಲಿಲ್ಲ. ಧನ್ಯವಾದಗಳು.',
    peerLeft: 'ಇನ್ನೊಬ್ಬರು ಕರೆ ಕಡಿತಗೊಳಿಸಿದ್ದಾರೆ. ಧನ್ಯವಾದಗಳು.',
    repeat: 'ಕ್ಷಮಿಸಿ, ದಯವಿಟ್ಟು ಮತ್ತೊಮ್ಮೆ ಹೇಳಿ.',
    oneMoment: 'ಒಂದು ಕ್ಷಣ.',
    echoReady: 'ಎಕೋ ಪರೀಕ್ಷೆ. ಏನಾದರೂ ಹೇಳಿ, ಅದನ್ನು ಮತ್ತೆ ಕೇಳುತ್ತೀರಿ.',
    singleReady: 'ಅನುವಾದ ಪರೀಕ್ಷೆ. ಮಾತನಾಡಿ, ನಿಮಗೆ ಅನುವಾದ ಕೇಳಿಸುತ್ತದೆ.',
  },
};

const base = (lang) => String(lang || 'en').toLowerCase().split('-')[0];

// Lines that are translated ahead of time for a new language, most urgent first.
const WARM_KEYS = ['aiNotice', 'oneMoment', 'repeat', 'peerLeft', 'peerNoAnswer', 'peerJoined', 'onCall', 'waitForPeer', 'peerNotJoined'];

// overrides: { key: { lang: text } } replaces built-in lines, e.g. { aiNotice: { en: '...', ja: '...' } }.
// A language with no line of its own gets the English one (built-in or overridden) translated.
function createPhrasebook(translate, overrides = {}) {
  const table = {};
  for (const [lang, lines] of Object.entries(PHRASES)) table[lang] = { ...lines };
  for (const [key, byLang] of Object.entries(overrides)) {
    for (const [lang, text] of Object.entries(byLang || {})) {
      if (text) (table[base(lang)] ??= {})[key] = text;
    }
  }
  const cache = new Map(); // "ta:repeat" -> text

  function instant(key, lang) {
    const b = base(lang);
    return table[b]?.[key] ?? cache.get(`${b}:${key}`) ?? null;
  }

  // Returns the phrase in `lang`, translating (and caching) it if needed.
  async function get(key, lang, signal) {
    const hit = instant(key, lang);
    if (hit) return hit;
    const english = table.en[key];
    try {
      let out = '';
      for await (const t of translate(english, 'en-US', lang, [], signal)) out += t;
      out = out.trim();
      if (out) { cache.set(`${base(lang)}:${key}`, out); return out; }
    } catch { /* fall through to English */ }
    return english;
  }

  // Translates the common lines for a new language in the background, so they play instantly later.
  const warmed = new Set();
  function warm(lang) {
    const b = base(lang);
    if (warmed.has(b)) return;
    warmed.add(b);
    (async () => {
      for (const key of WARM_KEYS) {
        if (!instant(key, lang)) await get(key, lang);
      }
    })();
  }

  return { instant, get, warm, cache };
}

// The phrasebook a call bridge uses: the AI notice wording from the config, and the two configured
// languages translated ahead of time so the first call doesn't wait.
function createCallPhrasebook(config, translate) {
  const phrasebook = createPhrasebook(translate, { aiNotice: config.aiNotice?.text ?? {} });
  for (const lang of new Set([config.langA, config.langB].filter(Boolean))) phrasebook.warm(lang);
  return phrasebook;
}

module.exports = { createPhrasebook, createCallPhrasebook, base };

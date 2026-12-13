// Fixed lines the system says on its own. English and Hindi are written out so they play
// instantly and still work if the translator is down. Other languages are translated
// once from English and cached; English is the fallback.
const PHRASES = {
  en: {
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
};

const base = (lang) => String(lang || 'en').toLowerCase().split('-')[0];

function createPhrasebook(translate) {
  const cache = new Map(); // "ta:repeat" -> text

  function instant(key, lang) {
    const b = base(lang);
    return PHRASES[b]?.[key] ?? cache.get(`${b}:${key}`) ?? null;
  }

  // Returns the phrase in `lang`, translating (and caching) it if needed.
  async function get(key, lang, signal) {
    const hit = instant(key, lang);
    if (hit) return hit;
    const english = PHRASES.en[key];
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
    if (PHRASES[b] || warmed.has(b)) return;
    warmed.add(b);
    (async () => {
      for (const key of ['oneMoment', 'repeat', 'peerLeft', 'peerNoAnswer', 'peerJoined', 'onCall', 'waitForPeer', 'peerNotJoined']) {
        if (!cache.has(`${b}:${key}`)) await get(key, lang);
      }
    })();
  }

  return { instant, get, warm, cache };
}

module.exports = { PHRASES, createPhrasebook, base };

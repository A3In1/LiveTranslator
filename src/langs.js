// Language codes for the streaming pipeline. Sarvam names Indian English "en-IN", so a config of
// "en-US" is sent to Sarvam as "en-IN"; the rest of the app keeps using whatever LANG_A/LANG_B say.
const { base } = require('./phrases');

// Languages Sarvam's realtime speech recognition and Bulbul v4 Flash both cover (Sarvam docs, Dec 2026).
const SARVAM_LANGS = ['hi', 'kn', 'en', 'bn', 'ta', 'te', 'gu', 'ml', 'mr', 'pa', 'od'];

function sarvamCode(lang) {
  const b = base(lang);
  if (b === 'or') return 'od-IN';
  return `${b}-IN`;
}

const sarvamSupports = (lang) => SARVAM_LANGS.includes(base(lang) === 'or' ? 'od' : base(lang));

// Guesses the language of a transcript from its script. Used by the mock recognizer, and as a
// fallback when the recognizer does not say which language it heard.
function detectByScript(text) {
  const s = String(text || '');
  const count = (re) => (s.match(re) || []).length;
  const scores = [
    ['kn-IN', count(/[ಀ-೿]/g)],
    ['hi-IN', count(/[ऀ-ॿ]/g)],
    ['ta-IN', count(/[஀-௿]/g)],
    ['te-IN', count(/[ఀ-౿]/g)],
    ['bn-IN', count(/[ঀ-৿]/g)],
    ['en-IN', count(/[A-Za-z]/g)],
  ].sort((a, b) => b[1] - a[1]);
  return scores[0][1] ? scores[0][0] : null;
}

// Picks the configured language that matches a detected one ("en-IN" detected, "en-US" configured).
function matchLang(detected, allowed) {
  if (!detected) return null;
  return allowed.find((l) => base(l) === base(detected)) || null;
}

module.exports = { sarvamCode, sarvamSupports, detectByScript, matchLang, SARVAM_LANGS };

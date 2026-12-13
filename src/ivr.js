// The keypad menu (IVR=on). Before anyone is dialed, the caller hears "press 1 for Hindi, 2 for
// English...", then types the other person's number and presses #. The menu is in plain Twilio
// <Gather>/<Say>, so it works the same for both pipelines and costs nothing but the call itself.
const twilio = require('twilio');
const { base } = require('./phrases');

// What the menu says. Hindi and Kannada are written out; any other language uses the English lines.
// Kannada: written for this project; worth a check by a native speaker before a public demo.
const LINES = {
  en: {
    option: (name, n) => `For ${name}, press ${n}.`,
    badChoice: 'Sorry, that is not one of the choices.',
    askNumber: 'Please type the phone number of the person you want to call, then press the hash key.',
    badNumber: 'Sorry, that number cannot be called. Please type it again with the country code.',
    goodbye: 'Sorry, we could not set up your call. Goodbye.',
  },
  hi: {
    option: (name, n) => `${name} के लिए ${n} दबाइए।`,
    badChoice: 'माफ़ कीजिए, यह कोई विकल्प नहीं है।',
    askNumber: 'जिन्हें कॉल करना है, उनका फ़ोन नंबर डालिए, फिर हैश दबाइए।',
    badNumber: 'माफ़ कीजिए, इस नंबर पर कॉल नहीं हो सकती। कृपया देश के कोड के साथ नंबर फिर से डालिए।',
    goodbye: 'माफ़ कीजिए, आपकी कॉल नहीं जुड़ सकी। अलविदा।',
  },
  kn: {
    option: (name, n) => `${name} ಆಯ್ಕೆಗೆ ${n} ಒತ್ತಿ.`,
    badChoice: 'ಕ್ಷಮಿಸಿ, ಅದು ಆಯ್ಕೆಗಳಲ್ಲಿ ಇಲ್ಲ.',
    askNumber: 'ನೀವು ಕರೆ ಮಾಡಬೇಕಾದವರ ಫೋನ್ ಸಂಖ್ಯೆಯನ್ನು ನಮೂದಿಸಿ, ನಂತರ ಹ್ಯಾಶ್ ಒತ್ತಿ.',
    badNumber: 'ಕ್ಷಮಿಸಿ, ಆ ಸಂಖ್ಯೆಗೆ ಕರೆ ಮಾಡಲು ಸಾಧ್ಯವಿಲ್ಲ. ದಯವಿಟ್ಟು ದೇಶದ ಕೋಡ್‌ನೊಂದಿಗೆ ಮತ್ತೆ ನಮೂದಿಸಿ.',
    goodbye: 'ಕ್ಷಮಿಸಿ, ನಿಮ್ಮ ಕರೆಯನ್ನು ಸಂಪರ್ಕಿಸಲಾಗಲಿಲ್ಲ. ಧನ್ಯವಾದಗಳು.',
  },
};

const MAX_TRIES = 3; // per step; then the call ends

// Each line is said in its own language: [text, Twilio <Say> language].
function line(key, lang, ...args) {
  const own = LINES[base(lang)];
  const text = (own ?? LINES.en)[key];
  return [typeof text === 'function' ? text(...args) : text, own ? lang : 'en-US'];
}

// The same line in several languages, each once (two languages without lines both get English).
const lines = (key, langs) => [...new Map(langs.map((l) => line(key, l)).map((x) => [x.join('|'), x])).values()];

// A language's name as its speakers say it ("हिन्दी"), or in English when there are no lines for it.
function langName(lang) {
  const b = base(lang);
  try { return new Intl.DisplayNames([LINES[b] ? b : 'en'], { type: 'language' }).of(b) || lang; } catch { return lang; }
}

function createIvr(config) {
  const ivr = config.ivr;
  const action = (step) => `https://${config.publicHost}/ivr/${step}`;
  const say = (node, [text, lang]) => node.say({ ...(ivr.voices[base(lang)] && { voice: ivr.voices[base(lang)] }), language: lang }, text);

  // "Press 1 for Hindi, 2 for English", each option in its own language.
  function menuTwiml({ retry = false } = {}) {
    const r = new twilio.twiml.VoiceResponse();
    if (retry) for (const l of lines('badChoice', ivr.langs)) say(r, l); // no language chosen yet
    const g = r.gather({ input: 'dtmf', numDigits: 1, timeout: 6, action: action('lang'), method: 'POST', actionOnEmptyResult: true });
    ivr.langs.forEach((lang, i) => say(g, line('option', lang, langName(lang), i + 1)));
    return r.toString();
  }

  function numberTwiml(lang, { retry = false } = {}) {
    const r = new twilio.twiml.VoiceResponse();
    const g = r.gather({ input: 'dtmf', finishOnKey: '#', timeout: 10, action: action('number'), method: 'POST', actionOnEmptyResult: true });
    say(g, line(retry ? 'badNumber' : 'askNumber', lang));
    return r.toString();
  }

  function goodbyeTwiml(langs) {
    const r = new twilio.twiml.VoiceResponse();
    for (const l of lines('goodbye', langs)) say(r, l);
    r.hangup();
    return r.toString();
  }

  // Key "2" -> the second language in IVR_LANGS, or null.
  const pick = (digits) => (/^[1-9]$/.test(String(digits)) ? ivr.langs[Number(digits) - 1] ?? null : null);

  return { menuTwiml, numberTwiml, goodbyeTwiml, pick, MAX_TRIES };
}

// Typed digits -> an E.164 number this server may dial, or null.
// "00" is the international prefix; a 10-digit number (or 0 + 10 digits) gets IVR_COUNTRY_CODE.
function normalizeNumber(typed, { dialPrefixes = [], countryCode = '91' } = {}) {
  let d = String(typed ?? '').trim();
  if (!/^\d+$/.test(d)) return null;
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = countryCode + d.slice(1);
  else if (d.length === 10) d = countryCode + d;
  if (d.length < 8 || d.length > 15) return null;
  const e164 = `+${d}`;
  return dialPrefixes.some((p) => p.length > 1 && e164.startsWith(p)) ? e164 : null;
}

// Calls that came in through /voice and are still in the menu: callSid -> { from, lang, tries }.
// Only these may use the menu's steps, and they are forgotten after ttlMs.
function createIvrCalls({ ttlMs = 10 * 60 * 1000, now = Date.now } = {}) {
  const calls = new Map();
  const sweep = () => { for (const [sid, c] of calls) if (now() - c.at > ttlMs) calls.delete(sid); };
  return {
    begin(sid, from) { sweep(); calls.set(sid, { from, lang: null, tries: 0, at: now() }); },
    get(sid) { sweep(); return calls.get(sid) ?? null; },
    end(sid) { calls.delete(sid); },
  };
}

module.exports = { createIvr, createIvrCalls, normalizeNumber };

// The exact-details guard. Numbers (flat numbers, OTPs, phone numbers, pin codes, amounts) are
// taken out of a line before it goes to the translator and replaced by placeholders like [#1].
// After translation they are put back exactly. Long ones (4 or more digits) are spelled out digit by
// digit in the listener's language, so the voice reads "one two zero four", never "twelve hundred and
// four", and an LLM can never turn 1204 into 1402.
const { base } = require('./phrases');

const DIGIT_WORDS = {
  en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'],
  hi: ['शून्य', 'एक', 'दो', 'तीन', 'चार', 'पाँच', 'छह', 'सात', 'आठ', 'नौ'],
  kn: ['ಸೊನ್ನೆ', 'ಒಂದು', 'ಎರಡು', 'ಮೂರು', 'ನಾಲ್ಕು', 'ಐದು', 'ಆರು', 'ಏಳು', 'ಎಂಟು', 'ಒಂಬತ್ತು'],
};

// Spoken single digits a transcript may contain instead of numerals ("four eight two one").
const SPOKEN = new Map();
for (const words of Object.values(DIGIT_WORDS)) words.forEach((w, d) => SPOKEN.set(w, d));
for (const [w, d] of [['oh', 0], ['zero', 0], ['जीरो', 0], ['ज़ीरो', 0], ['पांच', 5], ['छः', 6], ['छे', 6], ['ಸೊನ್ನೆ', 0]]) SPOKEN.set(w, d);

// Devanagari (०-९) and Kannada (೦-೯) digits are normalised to 0-9.
const toAscii = (s) => s.replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x966)).replace(/[೦-೯]/g, (c) => String(c.charCodeAt(0) - 0xce6));

const NUMBER = /[₹$]?\s?[0-9०-९೦-೯]+(?:[ \-.,:/][0-9०-९೦-೯]+)*/g;
const PLACEHOLDER = /\[\s*#\s*(\d+)\s*\]/g;

// Finds runs of 3 or more spoken digit words ("four eight two one") and turns them into numerals.
function spokenToDigits(text) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const key = (w) => w.replace(/[,.।?!]+$/, '').toLowerCase();
  const out = [];
  for (let i = 0; i < words.length;) {
    let j = i;
    while (j < words.length && SPOKEN.has(key(words[j]))) {
      j++;
      if (/[,.।?!]$/.test(words[j - 1])) break; // a comma or full stop ends the number
    }
    if (j - i >= 3) {
      const run = words.slice(i, j);
      out.push(run.map((w) => SPOKEN.get(key(w))).join('') + (run.at(-1).match(/[,.।?!]+$/)?.[0] ?? ''));
      i = j;
    } else {
      out.push(words[i]);
      i++;
    }
  }
  return out.join(' ');
}

// protect("Flat 1204, OTP 4821") -> { text: "Flat [#1], OTP [#2]", items: [{ id: 1, digits: '1204', raw: '1204' }, ...] }
function protect(text) {
  const items = [];
  const out = spokenToDigits(String(text)).replace(NUMBER, (raw) => {
    const trimmed = raw.trim();
    const digits = toAscii(trimmed).replace(/[^0-9]/g, '');
    if (!digits) return raw;
    // Amounts (₹1500) and numbers with a ":", "." "," or "/" (10:30, 2.5, 1,500) are kept as written.
    // Codes and phone numbers, written with or without spaces or dashes, are spelled out when long.
    const asWritten = /^[₹$]/.test(trimmed) || /[:.,/]/.test(trimmed);
    const spell = !asWritten && digits.length >= 4;
    const id = items.length + 1;
    items.push({ id, raw: trimmed, digits, value: spell ? digits : toAscii(trimmed), spell });
    return (raw.startsWith(' ') ? ' ' : '') + `[#${id}]`;
  });
  return { text: out, items };
}

// How a number is read out in a language. Groups of three for long numbers, so the voice pauses.
function spellDigits(digits, lang) {
  const words = DIGIT_WORDS[base(lang)];
  if (!words) return digits.replace(/(\d{3})(?=\d)/g, '$1 ');
  // Up to 6 digits in one go; a 10-digit mobile number as 5 and 5, as people say it; others in fours.
  const groups = digits.length <= 6 ? [digits] : digits.length === 10 ? [digits.slice(0, 5), digits.slice(5)] : digits.match(/\d{1,4}/g);
  return groups.map((g) => [...g].map((d) => words[Number(d)]).join(' ')).join(', ');
}

// How one number is put back: spelled out in `lang` when long and mode is 'spoken', else as written.
const render = (it, lang, mode = 'spoken') => (mode === 'spoken' && it.spell ? spellDigits(it.digits, lang) : it.value);

// Replaces the placeholders in `text`, noting in `used` which numbers were put back.
function fill(text, items, lang, mode, used) {
  return String(text).replace(PLACEHOLDER, (m, id) => {
    const it = items.find((x) => x.id === Number(id));
    if (!it) return '';
    used.add(it.id);
    return render(it, lang, mode);
  });
}

// The numbers the translator dropped, said at the end rather than lost.
function leftOver(items, lang, mode, used) {
  return items.filter((it) => !used.has(it.id)).map((it) => render(it, lang, mode)).join(', ');
}

// Puts the numbers back. mode 'spoken' spells long numbers out in `lang`; 'written' keeps digits.
function restore(text, items, lang, { mode = 'spoken' } = {}) {
  const used = new Set();
  let out = fill(text, items, lang, mode, used);
  const missing = leftOver(items, lang, mode, used);
  if (missing) out = `${out.trim()} ${missing}`;
  return out.replace(/\s+([,.।?!])/g, '$1').replace(/\s{2,}/g, ' ').trim();
}

// Wraps a translator (async generator) so every line goes through the guard. Text is passed on as
// soon as it holds no half-finished placeholder, so one split across two tokens can't leak out.
function guardTranslator(translate, { onItems } = {}) {
  return async function* guarded(text, from, to, history, signal, opts) {
    const { text: safe, items } = protect(text);
    if (!items.length) { yield* translate(text, from, to, history, signal, opts); return; }
    onItems?.(items, { text, from, to });
    const used = new Set();
    let pending = '';
    for await (const tok of translate(safe, from, to, history, signal, opts)) {
      pending += tok;
      // Everything before an unclosed "[" can go out now; the rest waits until it closes.
      const open = pending.lastIndexOf('[');
      const cut = open >= 0 && !pending.slice(open).includes(']') ? open : pending.length;
      if (cut > 0) { yield fill(pending.slice(0, cut), items, to, 'spoken', used); pending = pending.slice(cut); }
    }
    const tail = fill(pending, items, to, 'spoken', used);
    const missing = leftOver(items, to, 'spoken', used);
    const extra = missing ? ` ${missing}` : '';
    if (tail || extra) yield tail + extra;
  };
}

module.exports = { protect, restore, spellDigits, guardTranslator, spokenToDigits, toAscii };

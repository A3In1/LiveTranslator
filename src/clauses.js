// Clause cutting: decides when part of what someone is still saying can go to the translator,
// so the listener hears the first clause while the speaker is still on the second.
//
// Speech recognition sends growing partial transcripts ("मैं गेट", "मैं गेट पर हूँ और", ...).
// Words count as settled once two partials in a row agree on them. Settled words are cut into a
// clause at punctuation or just before a joining word ("और", "ಆದರೆ", "but"), as long as the clause
// has at least minWords words. When the speaker stops, the final transcript's remaining words are
// sent as the last clause.
const JOINERS = new Set([
  // English
  'and', 'but', 'so', 'because', 'then', 'also', 'or', 'which', 'where', 'when', 'if',
  // Hindi
  'और', 'लेकिन', 'मगर', 'तो', 'क्योंकि', 'कि', 'फिर', 'या', 'जब', 'अगर', 'इसलिए', 'वरना',
  // Kannada
  'ಮತ್ತು', 'ಆದರೆ', 'ಅದಕ್ಕೆ', 'ಏಕೆಂದರೆ', 'ನಂತರ', 'ಆಮೇಲೆ', 'ಅಥವಾ', 'ಹಾಗಾಗಿ', 'ಇಲ್ಲವಾದರೆ', 'ಅಂದರೆ',
]);
const ENDS_CLAUSE = /[,.।?!;]$/;

const words = (t) => String(t || '').trim().split(/\s+/).filter(Boolean);
const norm = (w) => w.toLowerCase().replace(/[,.।?!;"'“”]/g, '');

function createClauseCutter({ minWords = 4, maxWords = 14 } = {}) {
  let prev = [];
  let sent = 0; // words already sent as clauses

  function cut(stable) {
    const out = [];
    let start = sent;
    for (let i = start; i < stable.length; i++) {
      const len = i - start + 1;
      const endsHere = ENDS_CLAUSE.test(stable[i]);
      const nextJoins = i + 1 < stable.length && JOINERS.has(norm(stable[i + 1]));
      if ((len >= minWords && (endsHere || nextJoins)) || len >= maxWords) {
        out.push(stable.slice(start, i + 1).join(' '));
        start = i + 1;
      }
    }
    sent = start;
    return out;
  }

  // A newer partial transcript of the current utterance. Returns clauses ready to translate.
  function partial(text) {
    const cur = words(text);
    let common = 0;
    while (common < cur.length && common < prev.length && cur[common] === prev[common]) common++;
    prev = cur;
    // The last word of a partial may still be growing, so it never counts as settled.
    const stable = cur.slice(0, Math.min(common, cur.length - 1));
    if (stable.length <= sent) return [];
    return cut(stable);
  }

  // The final transcript of the utterance. Returns whatever has not been sent yet, then resets.
  function final(text) {
    const all = words(text);
    const rest = all.slice(sent).join(' ');
    reset();
    return rest ? [rest] : [];
  }

  function reset() { prev = []; sent = 0; }

  return { partial, final, reset, get sentWords() { return sent; } };
}

module.exports = { createClauseCutter, JOINERS };

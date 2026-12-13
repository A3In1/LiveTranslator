// Remembers which language each phone number speaks, so nobody is asked twice and there is no menu.
// The first time a number calls, the language is detected from what the person says and saved here.
// A JSON file is enough for the demo: { "+919900000001": { "lang": "kn-IN", "updated": "..." } }.
// It holds phone numbers, so keep it out of git (data/ is in .gitignore).
const fs = require('fs');
const path = require('path');

function createDirectory({ file = '', log = console } = {}) {
  let entries = {};
  if (file) {
    try { entries = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
      if (err.code !== 'ENOENT') log.error?.(`[directory] could not read ${file}: ${err.message}`);
    }
  }
  const key = (num) => String(num || '').replace(/[^\d+]/g, '');

  function get(num) {
    const k = key(num);
    return (k && entries[k]?.lang) || null;
  }

  function set(num, lang) {
    const k = key(num);
    if (!k || !lang) return;
    if (entries[k]?.lang === lang) return;
    entries[k] = { lang, updated: new Date().toISOString() };
    save();
  }

  function remove(num) {
    delete entries[key(num)];
    save();
  }

  function save() {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(entries, null, 2) + '\n');
    } catch (err) { log.error?.(`[directory] could not write ${file}: ${err.message}`); }
  }

  return { get, set, remove, all: () => ({ ...entries }) };
}

module.exports = { createDirectory };

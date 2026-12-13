// Remembers which language each phone number speaks, so nobody is asked twice and there is no menu.
// The first time a number calls, the language is detected from what the person says and saved here.
//
// A JSON file is enough for the demo. Phone numbers are personal data, so the file never holds them:
// each number is stored as a keyed hash (HMAC-SHA256 with DIRECTORY_KEY, else the Twilio auth token),
// which can't be turned back into the number without the key.
//   { "h:3f9a...": { "lang": "kn-IN", "updated": "2026-12-13T05:00:00.000Z" } }
// Entries not used for `days` days are dropped, the file is readable by this user only, and it is
// written to a temporary file first so a crash can't leave half a file. Keep it out of git (data/ is
// in .gitignore). A file from an older version, keyed by plain numbers, is converted when it is read.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DAY = 24 * 60 * 60 * 1000;

function createDirectory({ file = '', key = '', days = 180, log = console, now = Date.now } = {}) {
  const digits = (num) => String(num || '').replace(/[^\d+]/g, '');
  // With no key at all (the simulator), numbers are still hashed, but someone with the file could
  // test candidate numbers against it, so set DIRECTORY_KEY or TWILIO_AUTH_TOKEN for real calls.
  const hash = (d) => `h:${(key ? crypto.createHmac('sha256', key) : crypto.createHash('sha256')).update(d).digest('hex')}`;
  const id = (num) => { const d = digits(num); return d ? hash(d) : ''; };
  const expired = (e) => days > 0 && now() - Date.parse(e?.updated || 0) > days * DAY;

  let entries = {};
  let changed = false;
  if (file) {
    try { entries = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (err) {
      if (err.code !== 'ENOENT') log.error?.(`[directory] could not read ${file}: ${err.message}`);
    }
  }
  for (const [k, e] of Object.entries(entries)) {
    if (!e || typeof e.lang !== 'string' || expired(e)) { delete entries[k]; changed = true; continue; }
    if (!k.startsWith('h:')) { delete entries[k]; entries[hash(digits(k))] = e; changed = true; } // older plain-number file
  }
  if (changed) save();

  function get(num) {
    const k = id(num);
    const e = k && entries[k];
    if (!e) return null;
    if (expired(e)) { delete entries[k]; save(); return null; }
    if (now() - Date.parse(e.updated) > DAY) { e.updated = new Date(now()).toISOString(); save(); } // still in use
    return e.lang;
  }

  function set(num, lang) {
    const k = id(num);
    if (!k || !lang) return;
    if (entries[k]?.lang === lang) return;
    entries[k] = { lang, updated: new Date(now()).toISOString() };
    save();
  }

  function remove(num) {
    const k = id(num);
    if (k && entries[k]) { delete entries[k]; save(); }
  }

  function save() {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) { log.error?.(`[directory] could not write ${file}: ${err.message}`); }
  }

  return { get, set, remove, size: () => Object.keys(entries).length };
}

module.exports = { createDirectory };

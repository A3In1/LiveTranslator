// One-time WebSocket tokens: the TwiML we hand Twilio for a call leg carries a fresh random token,
// and a WebSocket is only accepted when its first message ("setup" or "start") brings a live one.
// A token belongs to one call: the same call may reconnect with it until it expires, no other call can.
const crypto = require('crypto');

function createTokenStore({ ttlMs = 10 * 60 * 1000, max = 2000 } = {}) {
  const tokens = new Map(); // token -> { exp, sid }

  function prune(now) {
    for (const [t, v] of tokens) if (v.exp < now) tokens.delete(t);
    // Many webhook hits in a short time must not grow memory without limit: the oldest go first.
    while (tokens.size >= max) tokens.delete(tokens.keys().next().value);
  }

  function issue() {
    const now = Date.now();
    prune(now);
    const t = crypto.randomBytes(16).toString('hex');
    tokens.set(t, { exp: now + ttlMs, sid: null });
    return t;
  }

  function check(t, sid) {
    if (typeof t !== 'string' || typeof sid !== 'string' || !sid) return false;
    const v = tokens.get(t);
    if (!v || v.exp < Date.now()) return false;
    if (v.sid && v.sid !== sid) return false;
    v.sid = sid;
    return true;
  }

  return { issue, check, get size() { return tokens.size; } };
}

module.exports = { createTokenStore };

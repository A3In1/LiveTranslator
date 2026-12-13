// Checks on who may use the server: Twilio's signature on WebSocket handshakes, and limits on
// incoming calls so nobody can run up the bill by calling the number over and over.
const twilio = require('twilio');
const { maskNumbers } = require('./util');

// Twilio signs the WebSocket handshake it opens for ConversationRelay with X-Twilio-Signature,
// computed over the wss:// URL from the TwiML and no parameters. Twilio's docs don't say whether
// Media Streams handshakes are signed the same way, so the https:// form is accepted too, and with
// WS_SIGNATURE=check (the default) a handshake without a signature still gets in on its one-time token.
// Returns null when the handshake may go on, or the reason it may not.
function checkUpgradeSignature(req, config) {
  const mode = config.security?.wsSignature ?? 'check';
  const token = config.twilio.authToken;
  if (mode === 'off' || !token) return null; // no auth token: the simulator and tests
  const sig = req.headers['x-twilio-signature'];
  if (!sig) return mode === 'require' ? 'missing signature' : null;
  const urls = ['wss', 'https'].map((scheme) => `${scheme}://${config.publicHost}${req.url}`);
  return urls.some((u) => twilio.validateRequest(token, sig, u, {})) ? null : 'bad signature';
}

// Limits on new calls. Counts the calls that came in during the last hour, overall and per caller.
function createCallLimiter({ callsPerHour = 0, callsPerNumberPerHour = 0, allowedCallers = [], now = Date.now } = {}) {
  const HOUR = 60 * 60 * 1000;
  let recent = []; // [{ at, from }]
  const norm = (n) => String(n || '').replace(/[^\d+]/g, '');
  const allowed = new Set(allowedCallers.map(norm).filter(Boolean));

  // Returns null if the call may go ahead (and counts it), or why not.
  function admit(from) {
    const t = now();
    recent = recent.filter((c) => t - c.at < HOUR);
    const caller = norm(from) || 'unknown';
    if (allowed.size && !allowed.has(caller)) return `caller ${maskNumbers(caller)} is not in ALLOWED_CALLERS`;
    if (callsPerHour > 0 && recent.length >= callsPerHour) return `more than ${callsPerHour} calls in the last hour`;
    if (callsPerNumberPerHour > 0 && recent.filter((c) => c.from === caller).length >= callsPerNumberPerHour) {
      return `${maskNumbers(caller)} called more than ${callsPerNumberPerHour} times in the last hour`;
    }
    recent.push({ at: t, from: caller });
    return null;
  }
  return { admit };
}

module.exports = { checkUpgradeSignature, createCallLimiter };

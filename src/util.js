// Small helpers shared by both pipelines.

// Waits ms milliseconds; rejects early if `signal` aborts.
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
  });
}

// Parses one WebSocket message. Anything that is not a JSON object (null, a number, broken JSON) is
// dropped, so a stranger's message can never throw inside a socket handler and stop the server.
function parseMessage(raw) {
  try {
    const m = JSON.parse(raw);
    return m && typeof m === 'object' && !Array.isArray(m) ? m : null;
  } catch { return null; }
}

// Hides phone numbers in text meant for logs: "+919900000001" -> "+91•••••••01".
// Any run of 7 or more digits (spaces and dashes allowed inside) keeps its first 3 and last 2 digits.
function maskNumbers(text) {
  return String(text ?? '').replace(/\+?\d[\d \-]{5,}\d/g, (m) => {
    const digits = m.replace(/\D/g, '');
    if (digits.length < 7) return m;
    const plus = m.startsWith('+') ? '+' : '';
    return plus + digits.slice(0, 2) + '•'.repeat(digits.length - 4) + digits.slice(-2);
  });
}

module.exports = { sleep, parseMessage, maskNumbers };

// Everything spoken to one listener plays in order, never interleaved: each leg has a promise
// chain, and a job runs after the one before it, whether that one worked or failed.
function enqueue(leg, job, log = console) {
  leg.queue = leg.queue.then(job).catch((err) => log.error('[queue]', err.message));
  return leg.queue;
}

// Waits until everything queued for every leg has run (tests and simulators).
async function settle(sessions) {
  let before;
  do {
    before = [...sessions.values()].map((s) => s.queue);
    await Promise.all(before);
  } while ([...sessions.values()].some((s, i) => s.queue !== before[i]));
}

module.exports = { enqueue, settle };

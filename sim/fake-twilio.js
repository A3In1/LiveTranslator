// A stand-in for the Twilio REST client: records the calls it is asked to place or end.
const { EventEmitter } = require('events');

function createFakeTwilio({ failDial = false } = {}) {
  const events = new EventEmitter();
  const created = [];
  const updates = [];
  let n = 0;
  function calls(sid) {
    return {
      async update(params) {
        updates.push({ sid, ...params });
        events.emit('update', { sid, ...params });
        return { sid, status: params.status };
      },
    };
  }
  calls.create = async (opts) => {
    if (failDial) throw new Error('simulated dial failure');
    const sid = `CA_SIM_B_${++n}`;
    created.push({ sid, ...opts });
    events.emit('create', { sid, ...opts });
    return { sid };
  };
  const messages = [];
  const sms = {
    async create(opts) { messages.push(opts); events.emit('sms', opts); return { sid: `SM_SIM_${messages.length}` }; },
  };
  return { calls, created, updates, events, messages: sms, sent: messages };
}

module.exports = { createFakeTwilio };

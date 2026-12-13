const { EventEmitter } = require('node:events');
const { loadConfig } = require('../src/config');
const { createBridge } = require('../src/bridge');

const quiet = { log: () => {}, error: () => {} };

function testConfig(over = {}) {
  return { ...loadConfig({ PUBLIC_HOST: 'example.ngrok.app', LATENCY_LOG: '' }), fillerMs: 0, goodbyeMs: 0, ...over };
}

// A WebSocket double: records what the server sends to this call leg.
function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.sent = [];
  ws.send = (m) => ws.sent.push(JSON.parse(m));
  ws.close = (code) => { ws.readyState = 3; ws.closeCode = code; };
  return ws;
}

// Complete utterances a leg has heard (tokens joined until last:true).
function heard(ws) {
  const out = [];
  let cur = '';
  for (const m of ws.sent) {
    if (m.type !== 'text') continue;
    cur += m.token;
    if (m.last) { if (cur.trim()) out.push(cur.trim()); cur = ''; }
  }
  return out;
}

function setupBridge({ config = testConfig(), translate, hangups = [], records = [] } = {}) {
  const latency = { record: (e) => records.push(e) };
  const bridge = createBridge({
    config, translate, latency, log: quiet,
    hangup: async (sid) => { hangups.push(sid); },
  });
  function leg(callSid, params = {}) {
    const ws = fakeWs();
    bridge.attach(ws);
    ws.emit('message', JSON.stringify({ type: 'setup', callSid, customParameters: { token: bridge.issueToken(), ...params } }));
    return ws;
  }
  const say = (ws, text, extra = {}) => ws.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: text, last: true, ...extra }));
  return { bridge, leg, say, hangups, records, config };
}

const tick = () => new Promise((r) => setImmediate(r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const tagTranslate = async function* (text, from, to) { yield `[${from}>${to}] `; yield text; };

module.exports = { testConfig, fakeWs, heard, setupBridge, tick, wait, quiet, tagTranslate };

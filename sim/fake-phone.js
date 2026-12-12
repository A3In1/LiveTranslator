// A fake phone leg: reads the ConversationRelay TwiML our server returns, connects to /ws the
// way Twilio would, and speaks/listens with the same JSON messages ConversationRelay uses.
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const unescapeXml = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function parseRelayTwiml(xml) {
  const tag = xml.match(/<ConversationRelay\s([^>]*)>/);
  if (!tag) return null;
  const attrs = {};
  for (const [, k, v] of tag[1].matchAll(/(\w+)="([^"]*)"/g)) attrs[k] = unescapeXml(v);
  const params = {};
  for (const [, k, v] of xml.matchAll(/<Parameter name="([^"]*)" value="([^"]*)"\/>/g)) params[unescapeXml(k)] = unescapeXml(v);
  return { attrs, params };
}

class FakePhone extends EventEmitter {
  // localBase: e.g. "ws://127.0.0.1:3000" — replaces the public wss:// host from the TwiML.
  constructor(name, callSid, twiml, localBase) {
    super();
    const relay = parseRelayTwiml(twiml);
    if (!relay) throw new Error(`${name}: TwiML has no <ConversationRelay>: ${twiml}`);
    this.name = name;
    this.callSid = callSid;
    this.relay = relay;
    this.url = relay.attrs.url.replace(/^wss:\/\/[^/]+/, localBase);
    this.heard = []; // complete utterances spoken to this phone
    this.partial = '';
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.on('open', () => {
        this.ws.send(JSON.stringify({
          type: 'setup', sessionId: `VX_${this.callSid}`, callSid: this.callSid,
          from: '+10000000000', to: '+10000000001', direction: 'inbound', customParameters: this.relay.params,
        }));
        resolve(this);
      });
      this.ws.on('message', (raw) => this.onMessage(JSON.parse(raw)));
      this.ws.on('close', () => { this.closed = true; this.emit('closed'); });
      this.ws.on('error', reject);
    });
  }

  onMessage(msg) {
    if (msg.type !== 'text') return this.emit('other', msg);
    if (!this.partial) this.partialFixed = msg.interruptible === false; // the first token sets it for the line
    this.partial += msg.token;
    this.emit('token', msg.token);
    if (msg.last) {
      const line = this.partial.trim();
      const interruptible = !this.partialFixed;
      this.partial = '';
      if (line) { this.heard.push(line); this.emit('heard', line, { interruptible }); }
    }
  }

  say(text) {
    this.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: text, lang: this.relay.attrs.transcriptionLanguage, last: true }));
  }

  interrupt() {
    this.ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: this.partial, durationUntilInterruptMs: 400 }));
  }

  hangUp() {
    this.ws.close();
  }

  // Resolves once this phone has heard `count` utterances in total.
  waitHeard(count, timeoutMs = 15000) {
    if (this.heard.length >= count) return Promise.resolve(this.heard);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.off('heard', on); reject(new Error(`${this.name} heard ${this.heard.length}/${count} lines: ${JSON.stringify(this.heard)}`)); }, timeoutMs);
      const on = () => { if (this.heard.length >= count) { clearTimeout(t); this.off('heard', on); resolve(this.heard); } };
      this.on('heard', on);
    });
  }
}

module.exports = { FakePhone, parseRelayTwiml };

// A fake phone leg for the streaming pipeline: reads the <Stream> TwiML our server returns,
// connects to /media the way Twilio would, and speaks Twilio's Media Streams messages:
// a 20 ms mu-law frame every 20 ms (silence when nobody talks, a clip when "speaking"),
// and it plays back (records) the audio the server sends, honouring "clear" and echoing "mark".
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { FRAME_BYTES, frames, rms, SILENCE_BYTE, durationMs } = require('../src/media/mulaw');

const unescapeXml = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function parseStreamTwiml(xml) {
  const tag = xml.match(/<Stream\s([^>]*)>/);
  if (!tag) return null;
  const url = unescapeXml(tag[1].match(/url="([^"]*)"/)[1]);
  const params = {};
  for (const [, k, v] of xml.matchAll(/<Parameter name="([^"]*)" value="([^"]*)"\/>/g)) params[unescapeXml(k)] = unescapeXml(v);
  return { url, params };
}

class FakeMediaPhone extends EventEmitter {
  constructor(name, callSid, twiml, localBase, { voiceThreshold = 400 } = {}) {
    super();
    const st = parseStreamTwiml(twiml);
    if (!st) throw new Error(`${name}: TwiML has no <Stream>: ${twiml}`);
    this.name = name;
    this.callSid = callSid;
    this.params = st.params;
    this.url = st.url.replace(/^wss:\/\/[^/]+/, localBase);
    this.streamSid = `MZ_${callSid}`;
    this.voiceThreshold = voiceThreshold;
    this.outQueue = []; // frames still to "say"
    this.received = []; // all audio the server sent, as played (Buffer chunks)
    this.recording = []; // what this phone's earpiece played, with silences, for saving as WAV
    this.firstAudioTimes = []; // wall-clock times audio started arriving after a quiet gap
    this.lastAudioAt = 0;
    this.clears = 0;
    this.closed = false;
    this.speechEndAt = null; // when this phone's last clip stopped sounding
    this.chunk = 0;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.on('open', () => {
        this.send({ event: 'connected', protocol: 'Call', version: '1.0.0' });
        this.send({
          event: 'start', sequenceNumber: '1', streamSid: this.streamSid,
          start: {
            accountSid: 'AC_SIM', streamSid: this.streamSid, callSid: this.callSid, tracks: ['inbound'],
            mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 }, customParameters: this.params,
          },
        });
        this.startTicker();
        resolve(this);
      });
      this.ws.on('message', (raw) => this.onMessage(JSON.parse(raw)));
      this.ws.on('close', () => { this.closed = true; this.stopTicker(); this.emit('closed'); });
      this.ws.on('error', reject);
    });
  }

  send(msg) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg)); }

  // Sends one 20 ms frame every 20 ms, like a phone line, correcting for timer drift.
  startTicker() {
    const t0 = Date.now();
    let n = 0;
    const tick = () => {
      if (this.closed) return;
      const due = Math.floor((Date.now() - t0) / 20) + 1;
      while (n < due) { n++; this.sendFrame(); }
      this.timer = setTimeout(tick, 20 - ((Date.now() - t0) % 20));
    };
    tick();
  }
  stopTicker() { clearTimeout(this.timer); }

  sendFrame() {
    const f = this.outQueue.shift() ?? Buffer.alloc(FRAME_BYTES, SILENCE_BYTE);
    if (rms(f) > this.voiceThreshold) this.speechEndAt = Date.now() + 20;
    if (this.outQueue.length === 0 && this.speaking) { this.speaking = false; this.emit('saidAll'); }
    this.send({ event: 'media', sequenceNumber: String(++this.chunk + 1), streamSid: this.streamSid, media: { track: 'inbound', chunk: String(this.chunk), timestamp: String(this.chunk * 20), payload: f.toString('base64') } });
  }

  // Plays a clip (8 kHz mu-law) into the call. Resolves when it has all been sent.
  say(clip) {
    this.speaking = true;
    this.outQueue.push(...frames(clip));
    return new Promise((r) => this.once('saidAll', r));
  }

  onMessage(msg) {
    if (msg.event === 'media') {
      const buf = Buffer.from(msg.media.payload, 'base64');
      const now = Date.now();
      if (now - this.lastAudioAt > 600 && this.playEnd() < now) { this.firstAudioTimes.push(now); this.emit('audioStart', now); }
      this.lastAudioAt = now;
      // Earpiece timeline: gaps between bursts become silence in the recording.
      const gap = Math.max(0, now - Math.max(this.playEnd(), this.recStart ?? now));
      if (this.recStart == null) this.recStart = now;
      if (gap > 20) this.recording.push(Buffer.alloc(Math.round(gap * 8), SILENCE_BYTE));
      this.recording.push(buf);
      this.received.push(buf);
      this.playedUntil = Math.max(this.playEnd(), now) + durationMs(buf.length);
      this.emit('audio', buf);
    } else if (msg.event === 'clear') {
      this.clears++;
      this.playedUntil = Date.now();
      this.emit('clear');
    } else if (msg.event === 'mark') {
      // Twilio echoes a mark once the audio before it has played.
      const wait = Math.max(0, this.playEnd() - Date.now());
      setTimeout(() => this.send({ event: 'mark', streamSid: this.streamSid, mark: msg.mark }), wait);
      this.emit('mark', msg.mark.name);
    }
  }

  playEnd() { return this.playedUntil ?? 0; }

  // Resolves when nothing has been playing for quietMs.
  async waitQuiet(quietMs = 800, timeoutMs = 30000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (Date.now() - Math.max(this.playEnd(), this.lastAudioAt) > quietMs) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`${this.name} never went quiet`);
  }

  // Drops the line without a "stop" message (for cleaning up after a test).
  destroy() { this.closed = true; this.stopTicker(); this.ws?.terminate(); }

  hangUp() {
    this.send({ event: 'stop', streamSid: this.streamSid, stop: { accountSid: 'AC_SIM', callSid: this.callSid } });
    this.ws.close();
  }
}

module.exports = { FakeMediaPhone, parseStreamTwiml };

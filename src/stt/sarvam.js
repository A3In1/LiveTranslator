// Streaming speech recognition with Sarvam Saaras v4 over its realtime WebSocket.
// Twilio's 8 kHz mu-law audio goes in as is (encoding=mulaw, sample_rate=8000).
//
// Protocol (Sarvam docs, "speech-to-text-realtime", read Dec 2026):
//   wss://api.sarvam.ai/speech-to-text-realtime/ws?language_code=hi-IN&model=saaras:v4&...
//   header Api-Subscription-Key: <key>
//   client: { event: 'audio_input', audio: <base64> }, { event: 'config.update', language_code }, { event: 'ping' }, { event: 'end' }
//   server: session.begin, vad.speech_start, vad.speech_end, transcript.partial, transcript.final
//           ({ utterance_idx, text, language? }), error ({ code, message, is_fatal }), pong, session.end
//
// open() returns a session that emits: 'speechStart', 'speechEnd', 'partial' {text, idx, language},
// 'final' {text, idx, language}, 'error' (Error). write(buf) takes mu-law audio of any length.
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { sarvamCode } = require('../langs');

const DEFAULT_URL = 'wss://api.sarvam.ai/speech-to-text-realtime/ws';

function createSarvamStt({
  apiKey, url = DEFAULT_URL, model = 'saaras:v4', streamType = 'fast', mode = 'transcribe',
  silenceMs = 500, chunkMs = 100, prompt = '', log = console, WebSocketImpl = WebSocket,
} = {}) {
  function open({ lang } = {}) {
    const ev = new EventEmitter();
    const chunkBytes = Math.round(8 * chunkMs); // 8 bytes per ms at 8 kHz mu-law
    let ws = null;
    let ready = false;
    let closed = false;
    let pending = []; // audio buffered while connecting (capped)
    let pendingBytes = 0;
    let acc = [];
    let accBytes = 0;
    let retries = 0;
    let pingTimer = null;

    function connect() {
      const q = new URLSearchParams({
        language_code: lang ? sarvamCode(lang) : 'auto',
        model, stream_type: streamType, mode,
        encoding: 'mulaw', sample_rate: '8000',
        endpointing: 'vad', silence_duration_ms: String(silenceMs),
      });
      if (prompt) q.set('prompt', prompt);
      ws = new WebSocketImpl(`${url}?${q}`, { headers: { 'Api-Subscription-Key': apiKey } });
      ws.on('open', () => {
        ready = true;
        retries = 0;
        for (const b of pending) sendAudio(b);
        pending = []; pendingBytes = 0;
        pingTimer = setInterval(() => sendJson({ event: 'ping' }), 20000);
      });
      ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw); } catch { return; }
        switch (m.event) {
          case 'vad.speech_start': ev.emit('speechStart', { idx: m.utterance_idx }); break;
          case 'vad.speech_end': ev.emit('speechEnd', { idx: m.utterance_idx }); break;
          case 'transcript.partial': ev.emit('partial', { text: m.text || '', idx: m.utterance_idx, language: m.language || null }); break;
          case 'transcript.final': ev.emit('final', { text: m.text || '', idx: m.utterance_idx, language: m.language || null }); break;
          case 'error': {
            const err = new Error(`Sarvam STT ${m.code}: ${m.message}`);
            err.fatal = !!m.is_fatal;
            ev.emit('error', err);
            break;
          }
          default: // session.begin, pong, config.updated, session.end
        }
      });
      ws.on('error', (err) => ev.emit('error', new Error(`Sarvam STT socket: ${err.message}`)));
      ws.on('close', (code, reason) => {
        ready = false;
        clearInterval(pingTimer);
        if (closed) return;
        // Dropped mid-call: reconnect a few times, then give up and say so.
        if (retries++ < 3) {
          log.error?.(`[stt] Sarvam closed (${code} ${reason}); reconnecting`);
          setTimeout(() => { if (!closed) connect(); }, 200 * retries);
        } else ev.emit('error', Object.assign(new Error(`Sarvam STT closed (${code} ${reason})`), { fatal: true }));
      });
    }

    function sendJson(obj) { if (ws?.readyState === 1) ws.send(JSON.stringify(obj)); }
    function sendAudio(buf) { sendJson({ event: 'audio_input', audio: buf.toString('base64') }); }

    function write(buf) {
      if (closed) return;
      acc.push(buf); accBytes += buf.length;
      if (accBytes < chunkBytes) return;
      const chunk = Buffer.concat(acc);
      acc = []; accBytes = 0;
      if (ready) sendAudio(chunk);
      else if (pendingBytes < 8000 * 5) { pending.push(chunk); pendingBytes += chunk.length; } // keep up to 5 s
    }

    // Once a person's language is known, recognition is pinned to it (applies from the next utterance).
    function setLanguage(l) {
      lang = l;
      sendJson({ event: 'config.update', language_code: sarvamCode(l) });
    }

    function close() {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      try { sendJson({ event: 'end' }); ws?.close(1000); } catch { /* already gone */ }
    }

    connect();
    return Object.assign(ev, { write, setLanguage, close, get lang() { return lang; }, provider: 'sarvam' });
  }
  return { open, name: `sarvam ${model} (${streamType})` };
}

module.exports = { createSarvamStt, DEFAULT_URL };

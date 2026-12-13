// Streaming speech with Sarvam Bulbul v4 Flash over its WebSocket, straight to 8 kHz mu-law,
// the format Twilio plays, so the audio is forwarded without conversion.
//
// Protocol (Sarvam docs, "Streaming Text-to-Speech API / WebSocket", read Dec 2026):
//   wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v4-flash&send_completion_event=true
//   header Api-Subscription-Key: <key>
//   client: { type: 'config', data: { language_code, speaker, output_audio_codec, speech_sample_rate, ... } }
//           { type: 'text', data: { text } }, { type: 'flush' }, { type: 'ping' }
//   server: { type: 'audio', data: { audio: <base64> } }, { type: 'event', data: { event_type: 'final' } },
//           { type: 'error', data: { message, code } }
//
// One connection per listener, opened when their call starts so the first line doesn't wait for
// a handshake. synth(text) yields mu-law Buffers as they arrive.
const WebSocket = require('ws');
const { sarvamCode } = require('../langs');
const { base } = require('../phrases');

const DEFAULT_URL = 'wss://api.sarvam.ai/text-to-speech/ws';

// Voices from Sarvam's Bulbul v4 Flash voice list (Dec 2026). Override with SARVAM_VOICE_<LANG>.
const DEFAULT_VOICES = { hi: 'shubh_hi_customer', kn: 'chaitra_kn_conversation', en: 'simran_en_customer' };

function createSarvamTts({
  apiKey, url = DEFAULT_URL, model = 'bulbul:v4-flash', voices = {}, pace = 1.0, minBufferSize = 30,
  log = console, WebSocketImpl = WebSocket,
} = {}) {
  function voiceFor(lang, voice) {
    return voice || voices[base(lang)] || DEFAULT_VOICES[base(lang)] || undefined; // undefined: Sarvam's default
  }

  function open({ lang, voice } = {}) {
    let ws = null;
    let opening = null;
    let configured = null; // the config last sent on this socket
    let listener = null; // the synth() currently reading audio
    let chain = Promise.resolve(); // one utterance at a time on a socket
    const pingTimers = new Set();
    let closed = false;

    function connect() {
      if (ws && ws.readyState <= 1) return opening;
      configured = null;
      ws = new WebSocketImpl(`${url}?model=${encodeURIComponent(model)}&send_completion_event=true`, { headers: { 'Api-Subscription-Key': apiKey } });
      const sock = ws;
      opening = new Promise((resolve, reject) => {
        sock.once('open', resolve);
        sock.once('error', reject);
        sock.once('close', () => reject(new Error('Sarvam TTS closed before opening')));
      });
      opening.catch(() => {}); // handled by whoever awaits it
      sock.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw); } catch { return; }
        if (sock === ws) listener?.(m);
      });
      // each socket has its own keep-alive timer (idle timeout is 60 s)
      const ping = setInterval(() => { if (sock.readyState === 1) sock.send('{"type":"ping"}'); }, 30000);
      pingTimers.add(ping);
      sock.on('close', () => { clearInterval(ping); pingTimers.delete(ping); if (sock === ws) listener?.({ type: 'closed' }); });
      sock.on('error', (err) => log.error?.(`[tts] Sarvam socket: ${err.message}`));
      return opening;
    }

    function sendConfig(l) {
      const data = {
        language_code: sarvamCode(l), speaker: voiceFor(l, voice), pace,
        output_audio_codec: 'mulaw', speech_sample_rate: 8000, min_buffer_size: minBufferSize,
      };
      if (!data.speaker) delete data.speaker;
      const key = JSON.stringify(data);
      if (key === configured) return;
      ws.send(JSON.stringify({ type: 'config', data }));
      configured = key;
    }

    // Yields mu-law audio for `text` in language `l` (defaults to the session's language).
    async function* synth(text, { lang: l = lang, signal } = {}) {
      let release;
      const turn = chain.then(() => new Promise((r) => { release = r; }));
      const waitFor = chain;
      chain = turn;
      await waitFor;
      const queue = [];
      let wake = null;
      let done = false;
      let error = null;
      const onAbort = () => { done = true; error = signal.reason ?? new Error('aborted'); try { ws?.close(1000); } catch { /* gone */ } wake?.(); };
      try {
        if (closed) throw new Error('speech session closed');
        await connect();
        signal?.throwIfAborted();
        signal?.addEventListener('abort', onAbort, { once: true });
        listener = (m) => {
          if (m.type === 'audio') queue.push(Buffer.from(m.data.audio, 'base64'));
          else if (m.type === 'event' && m.data?.event_type === 'final') done = true;
          else if (m.type === 'error') { error = new Error(`Sarvam TTS ${m.data?.code}: ${m.data?.message}`); done = true; }
          else if (m.type === 'closed') { if (!done) error ??= new Error('Sarvam TTS connection closed'); done = true; }
          wake?.();
        };
        sendConfig(l);
        ws.send(JSON.stringify({ type: 'text', data: { text } }));
        ws.send(JSON.stringify({ type: 'flush' }));
        while (true) {
          if (signal?.aborted) break;
          if (queue.length) { yield queue.shift(); continue; }
          if (done) break;
          await new Promise((r) => { wake = r; });
          wake = null;
        }
        if (error) throw error;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        listener = null;
        // Stopped early: the rest of this line's audio must not leak into the next one.
        if (!done) { try { ws?.close(1000); } catch { /* gone */ } }
        release();
        // A cut-off utterance closed the socket; open the next one now so it is ready.
        if (!closed && (!ws || ws.readyState > 1)) connect().catch(() => {});
      }
    }

    function close() {
      closed = true;
      for (const t of pingTimers) clearInterval(t);
      pingTimers.clear();
      try { ws?.close(1000); } catch { /* gone */ }
    }

    connect().catch((err) => log.error?.(`[tts] could not connect to Sarvam: ${err.message}`));
    return { synth, close, provider: 'sarvam' };
  }
  return { open, name: `sarvam ${model}` };
}

module.exports = { createSarvamTts, DEFAULT_VOICES, DEFAULT_URL };

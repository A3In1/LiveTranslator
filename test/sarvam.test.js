// The Sarvam clients against a local stand-in for Sarvam's WebSocket servers: what they send
// (address, key header, messages) and how they read what comes back. No real key needed.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { WebSocketServer } = require('ws');
const { createSarvamStt } = require('../src/stt/sarvam');
const { createSarvamTts } = require('../src/tts/sarvam');
const { silence } = require('../src/media/mulaw');
const { wait, quiet } = require('./helpers');

async function fakeSarvam(onConnection) {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const conns = [];
  wss.on('connection', (ws, req) => {
    const c = { ws, url: new URL(req.url, 'http://x'), key: req.headers['api-subscription-key'], got: [] };
    ws.on('message', (raw) => { const m = JSON.parse(raw); c.got.push(m); c.onMessage?.(m); });
    conns.push(c);
    onConnection?.(c);
  });
  await new Promise((r) => server.listen(0, r));
  const url = `ws://127.0.0.1:${server.address().port}`;
  return {
    url, conns,
    close: async () => {
      await wait(50);
      for (const c of wss.clients) c.terminate();
      for (const c of conns) c.ws.terminate();
      wss.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

test('Sarvam STT: connects with the right settings, sends 100 ms chunks, reads transcripts', async () => {
  const srv = await fakeSarvam();
  const stt = createSarvamStt({ apiKey: 'sk_test', url: srv.url, silenceMs: 500, log: quiet });
  const s = stt.open({}); // language unknown: auto-detect
  const events = [];
  for (const e of ['speechStart', 'speechEnd', 'partial', 'final']) s.on(e, (d) => events.push([e, d]));
  for (let i = 0; i < 10; i++) s.write(silence(20)); // 200 ms, written before the socket opens
  await wait(150);
  const c = srv.conns[0];
  assert.strictEqual(c.key, 'sk_test');
  assert.strictEqual(c.url.pathname, '/');
  const q = Object.fromEntries(c.url.searchParams);
  assert.deepStrictEqual(
    { lang: q.language_code, model: q.model, enc: q.encoding, rate: q.sample_rate, vad: q.endpointing, silence: q.silence_duration_ms },
    { lang: 'auto', model: 'saaras:v4', enc: 'mulaw', rate: '8000', vad: 'vad', silence: '500' },
  );
  const audio = c.got.filter((m) => m.event === 'audio_input');
  assert.strictEqual(audio.length, 2);
  assert.strictEqual(Buffer.from(audio[0].audio, 'base64').length, 800);

  c.ws.send(JSON.stringify({ event: 'vad.speech_start', utterance_idx: 0 }));
  c.ws.send(JSON.stringify({ event: 'transcript.partial', utterance_idx: 0, text: 'ನಮಸ್ಕಾರ', language: 'kn-IN' }));
  c.ws.send(JSON.stringify({ event: 'vad.speech_end', utterance_idx: 0 }));
  c.ws.send(JSON.stringify({ event: 'transcript.final', utterance_idx: 0, text: 'ನಮಸ್ಕಾರ, ಟವರ್ ಬಿ', language: 'kn-IN' }));
  await wait(50);
  assert.deepStrictEqual(events.map((e) => e[0]), ['speechStart', 'partial', 'speechEnd', 'final']);
  assert.deepStrictEqual(events[3][1], { text: 'ನಮಸ್ಕಾರ, ಟವರ್ ಬಿ', idx: 0, language: 'kn-IN' });

  s.setLanguage('kn-IN');
  await wait(30);
  assert.deepStrictEqual(c.got.at(-1), { event: 'config.update', language_code: 'kn-IN' });
  s.close();
  await wait(30);
  assert.deepStrictEqual(c.got.at(-1), { event: 'end' });
  await srv.close();
});

test('Sarvam STT: reports Sarvam errors and reconnects when dropped', async () => {
  const srv = await fakeSarvam();
  const s = createSarvamStt({ apiKey: 'k', url: srv.url, log: quiet }).open({ lang: 'hi-IN' });
  const errors = [];
  s.on('error', (e) => errors.push(e));
  await wait(100);
  assert.strictEqual(srv.conns[0].url.searchParams.get('language_code'), 'hi-IN');
  srv.conns[0].ws.send(JSON.stringify({ event: 'error', code: 'rate_limited', message: 'slow down', is_fatal: false }));
  await wait(30);
  assert.match(errors[0].message, /rate_limited/);
  srv.conns[0].ws.terminate();
  await wait(400);
  assert.strictEqual(srv.conns.length, 2, 'opened a new connection');
  s.close();
  await srv.close();
});

test('Sarvam TTS: configures 8 kHz mu-law with the voice, streams audio, keeps one socket', async () => {
  const srv = await fakeSarvam((c) => {
    c.onMessage = (m) => {
      if (m.type !== 'flush') return;
      const text = c.got.filter((x) => x.type === 'text').at(-1).data.text;
      for (let i = 0; i < 3; i++) c.ws.send(JSON.stringify({ type: 'audio', data: { audio: Buffer.alloc(80, i).toString('base64') } }));
      c.ws.send(JSON.stringify({ type: 'event', data: { event_type: 'final', text } }));
    };
  });
  const tts = createSarvamTts({ apiKey: 'sk_tts', url: srv.url, log: quiet });
  const s = tts.open({ lang: 'kn-IN' });
  const chunks = [];
  for await (const ch of s.synth('ನಮಸ್ಕಾರ')) chunks.push(ch);
  assert.strictEqual(chunks.length, 3);
  for await (const ch of s.synth('नमस्ते', { lang: 'hi-IN' })) chunks.push(ch);
  const c = srv.conns[0];
  assert.strictEqual(srv.conns.length, 1, 'one connection for both lines');
  assert.strictEqual(c.key, 'sk_tts');
  assert.strictEqual(c.url.searchParams.get('model'), 'bulbul:v4-flash');
  const configs = c.got.filter((m) => m.type === 'config').map((m) => m.data);
  assert.deepStrictEqual(configs.map((d) => [d.language_code, d.speaker, d.output_audio_codec, d.speech_sample_rate]), [
    ['kn-IN', 'chaitra_kn_conversation', 'mulaw', 8000],
    ['hi-IN', 'shubh_hi_customer', 'mulaw', 8000],
  ]);
  assert.deepStrictEqual(c.got.filter((m) => m.type !== 'config' && m.type !== 'ping').map((m) => m.type), ['text', 'flush', 'text', 'flush']);
  s.close();
  await srv.close();
});

test('Sarvam TTS: stopping a line early closes that socket so its audio cannot leak into the next', async () => {
  const srv = await fakeSarvam((c) => {
    c.onMessage = (m) => {
      if (m.type !== 'flush') return;
      let i = 0;
      const t = setInterval(() => {
        if (c.ws.readyState !== 1) return clearInterval(t);
        c.ws.send(JSON.stringify({ type: 'audio', data: { audio: Buffer.alloc(80).toString('base64') } }));
        if (++i === 20) { clearInterval(t); c.ws.send(JSON.stringify({ type: 'event', data: { event_type: 'final' } })); }
      }, 10);
    };
  });
  const s = createSarvamTts({ apiKey: 'k', url: srv.url, log: quiet }).open({ lang: 'hi-IN' });
  const ac = new AbortController();
  let n = 0;
  await assert.rejects(async () => {
    for await (const _ of s.synth('लंबी बात', { signal: ac.signal })) { if (++n === 2) ac.abort(new Error('interrupted')); }
  }, /interrupted/);
  let m = 0;
  for await (const _ of s.synth('अगली बात')) m++;
  assert.strictEqual(m, 20);
  assert.strictEqual(srv.conns.length, 2);
  s.close();
  await srv.close();
});

// Live phone translator MVP: two Twilio calls bridged through ConversationRelay + Groq.
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const twilio = require('twilio');
const Groq = require('groq-sdk');

const E = process.env;
const client = E.TWILIO_ACCOUNT_SID ? twilio(E.TWILIO_ACCOUNT_SID, E.TWILIO_AUTH_TOKEN) : null;
let groq;

// callSid -> { ws, lang, peer, history, queue, abort }
const sessions = new Map();
const outbound = new Map(); // A's callSid -> B's callSid (known before B answers)

const deps = { translate: groqTranslate }; // swapped in tests

const SYSTEM = (from, to) => `You are a live phone interpreter. Translate what the speaker says from ${from} into ${to}.
Keep the tone, emotion, politeness level and intent (e.g. formal "aap" vs informal "tu"). Translate idioms by meaning, not word for word.
The input is a speech-to-text transcript: it may have recognition errors or code-mixing (e.g. Hinglish). Infer what was meant.
Output ONLY the translation as natural spoken ${to}, in that language's native script. No quotes, notes or explanations.`;

async function* groqTranslate(text, from, to, history, signal) {
  groq ??= new Groq({ apiKey: E.GROQ_API_KEY });
  const context = history.length ? `Recent conversation (context only, do not translate):\n${history.join('\n')}\n\n` : '';
  const stream = await groq.chat.completions.create({
    model: E.GROQ_MODEL || 'llama-3.3-70b-versatile',
    stream: true,
    temperature: 0.3,
    messages: [
      { role: 'system', content: SYSTEM(from, to) },
      { role: 'user', content: `${context}Translate this:\n${text}` },
    ],
  }, { signal });
  for await (const chunk of stream) {
    const t = chunk.choices[0]?.delta?.content;
    if (t) yield t;
  }
}

function send(s, msg) {
  if (s.ws.readyState === 1) s.ws.send(JSON.stringify(msg));
}

// Translations to one listener play one after another, never interleaved.
function enqueue(dst, text, fromLang, history) {
  dst.queue = dst.queue.then(() => speakTo(dst, text, fromLang, history)).catch((err) => console.error('[queue]', err.message));
}

async function speakTo(dst, text, fromLang, history) {
  const ac = new AbortController();
  dst.abort = ac;
  const t0 = Date.now();
  let first = true;
  try {
    for await (const token of deps.translate(text, fromLang, dst.lang, history, ac.signal)) {
      if (first) { console.log(`[latency] first token in ${Date.now() - t0} ms`); first = false; }
      send(dst, { type: 'text', token, last: false });
    }
  } catch (err) {
    if (!ac.signal.aborted) console.error('[translate]', err.message);
  } finally {
    send(dst, { type: 'text', token: '', last: true });
    if (dst.abort === ac) dst.abort = null;
  }
}

// System messages are written in English and translated into the listener's language.
function notice(sid, text) {
  const s = sessions.get(sid);
  if (s) enqueue(s, text, 'en-US', []);
}

function relay(fromSid, text) {
  const src = sessions.get(fromSid);
  if (!src || !text?.trim()) return;
  const dst = sessions.get(src.peer);
  if (!dst) return notice(fromSid, 'The other person has not joined yet. Please wait.');
  console.log(`[${src.lang}] ${text}`);
  enqueue(dst, text, src.lang, [...src.history]);
  src.history.push(`${src.lang}: ${text}`);
  if (src.history.length > 6) src.history.shift();
}

async function hangup(sid) {
  if (!client || !sid) return;
  // in-progress calls take "completed", ringing ones need "canceled"
  for (const status of ['completed', 'canceled']) {
    try { return await client.calls(sid).update({ status }); } catch { /* try next */ }
  }
}

function attach(ws) {
  let sid;
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'setup') {
      sid = msg.callSid;
      const p = msg.customParameters || {};
      const s = { ws, lang: p.lang, peer: p.peer || outbound.get(sid), history: [], queue: Promise.resolve(), abort: null };
      sessions.set(sid, s);
      const peer = sessions.get(s.peer);
      if (peer) {
        peer.peer = sid;
        s.history = peer.history; // one shared context per conversation
        notice(s.peer, 'The other person has joined. You can speak now.');
        notice(sid, 'You are on a live translated call. Please speak now.');
      } else {
        notice(sid, 'Please wait while we connect the other person.');
      }
    } else if (msg.type === 'prompt') {
      relay(sid, msg.voicePrompt);
    } else if (msg.type === 'interrupt') {
      sessions.get(sid)?.abort?.abort(); // listener talked over the playback: stop it
    } else if (msg.type === 'error') {
      console.error('[relay error]', msg.description);
    }
  });
  ws.on('close', () => {
    const s = sessions.get(sid);
    if (!s) return;
    sessions.delete(sid);
    outbound.delete(sid);
    s.abort?.abort();
    hangup(s.peer);
  });
}

function relayTwiml(lang, voice, params) {
  const r = new twilio.twiml.VoiceResponse();
  const cr = r.connect().conversationRelay({
    url: `wss://${E.PUBLIC_HOST}/ws`,
    language: lang,
    transcriptionProvider: 'Google',
    ttsProvider: 'Google',
    ...(voice && { voice }),
  });
  for (const [name, value] of Object.entries({ lang, ...params })) cr.parameter({ name, value });
  return r.toString();
}

const app = express();
app.use(express.urlencoded({ extended: false }));
const verify = twilio.webhook({ validate: !!E.TWILIO_AUTH_TOKEN, host: E.PUBLIC_HOST, protocol: 'https' });

// Person A calls the Twilio number; we dial person B and bridge both legs.
app.post('/voice', verify, async (req, res) => {
  const aSid = req.body.CallSid;
  try {
    const b = await client.calls.create({
      to: E.B_NUMBER,
      from: E.TWILIO_NUMBER,
      twiml: relayTwiml(E.LANG_B, E.VOICE_B, { peer: aSid }),
      statusCallback: `https://${E.PUBLIC_HOST}/b-status?peer=${encodeURIComponent(aSid)}`,
      statusCallbackEvent: ['completed'],
    });
    outbound.set(aSid, b.sid);
    res.type('xml').send(relayTwiml(E.LANG_A, E.VOICE_A, {}));
  } catch (err) {
    console.error('[dial B]', err.message);
    const r = new twilio.twiml.VoiceResponse();
    r.say('Sorry, we could not reach the other person.');
    res.type('xml').send(r.toString());
  }
});

// B's call ended. If B never answered, tell A and hang up.
app.post('/b-status', verify, (req, res) => {
  const aSid = req.query.peer;
  if (['busy', 'no-answer', 'failed', 'canceled'].includes(req.body.CallStatus) && sessions.has(aSid)) {
    notice(aSid, 'The other person did not answer. Goodbye.');
    setTimeout(() => hangup(aSid), 6000);
  }
  res.sendStatus(204);
});

const server = http.createServer(app);
// shortcut: /ws does not check Twilio's signature, so anyone with the URL could use the Groq key; add validation before going public.
new WebSocketServer({ server, path: '/ws' }).on('connection', attach);

if (require.main === module) {
  for (const k of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_NUMBER', 'GROQ_API_KEY', 'B_NUMBER', 'LANG_A', 'LANG_B', 'PUBLIC_HOST']) {
    if (!E[k]) { console.error(`Missing ${k} in .env`); process.exit(1); }
  }
  const port = E.PORT || 3000;
  server.listen(port, () => console.log(`Live translator on :${port}, webhook https://${E.PUBLIC_HOST}/voice`));
}

module.exports = { attach, sessions, outbound, deps, relayTwiml };

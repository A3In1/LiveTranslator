#!/usr/bin/env node
// Runs a whole call locally, with no Twilio account and no phones:
// the real server, a fake Twilio client, and two fake phones speaking ConversationRelay messages.
// Uses real Groq translation if GROQ_API_KEY is set (in .env or the environment), otherwise a mock.
//
//   npm run simulate                       scripted Hindi ⇄ English call
//   npm run simulate -- --interactive      type lines as A or B yourself
//   npm run simulate -- --mode echo        phase 1 (one leg, echo)
//   npm run simulate -- --mode single      phase 2 (one leg, translated)
//   npm run simulate -- --no-answer        B never picks up
//   npm run simulate -- --mock             ignore GROQ_API_KEY and use the mock translator
//   npm run simulate -- --costs FILE       append what each call used (then: npm run cost-report -- FILE)
//   npm run simulate -- --pipeline stream  the Sarvam + Groq streaming pipeline (same as npm run simulate:stream)
// This script runs the relay pipeline; with PIPELINE=stream in .env it hands over to simulate-stream.js
// unless you pass --pipeline relay.
const pipelineArg = (() => { const i = process.argv.indexOf('--pipeline'); return i >= 0 ? process.argv[i + 1] : undefined; })();
try { process.loadEnvFile('.env'); } catch { /* no .env: fine */ }
if ((pipelineArg ?? process.env.PIPELINE) === 'stream') {
  require('./simulate-stream');
  return;
}
const readline = require('readline');
const { loadConfig } = require('../src/config');
const { createGroqTranslator, createMockTranslator } = require('../src/translator');
const { createLatencyLog, summarize } = require('../src/latency');
const { startHarness } = require('../sim/harness');
const { createCostLog } = require('../src/costs');

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

const env = { ...process.env, PIPELINE: 'relay' };
if (opt('--mode')) env.MODE = opt('--mode');
env.LATENCY_LOG = opt('--log') ?? '';
const config = { ...loadConfig(env), goodbyeMs: 300 };
const useGroq = !!config.groq.apiKey && !flag('--mock');
const translate = useGroq ? createGroqTranslator(config.groq) : createMockTranslator({ delayMs: 40 });

const quietLog = { log: () => {}, error: (...a) => console.error('  [server]', ...a) };
const latency = createLatencyLog({ file: config.latencyLog, log: () => {} });
const costs = createCostLog({ file: opt('--costs') ?? '', log: () => {} }); // then: npm run cost-report -- FILE
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function show(phone) {
  phone.on('heard', (line, { interruptible } = {}) => console.log(
    `  ${phone.name} hears (${phone.relay.attrs.ttsLanguage}): ${line}${interruptible === false ? '   [plays in full, talking over it does not cut it off]' : ''}`));
}

const SCRIPT = [
  ['a', 'नमस्ते, क्या आप मुझे ठीक से सुन पा रहे हैं?'],
  ['b', 'Yes, I can hear you clearly. How are you doing today?'],
  ['a', 'मैं ठीक हूँ, धन्यवाद। आप बताइए, कल की मीटिंग का क्या हुआ?'],
  ['b', 'The meeting went well. They liked our proposal.'],
  ['a', 'Actually मुझे थोड़ा late हो जाएगा, traffic बहुत ज़्यादा है।'],
  ['b', 'No problem at all, take your time.'],
];

async function main() {
  console.log(`Mode: ${config.mode}. Translator: ${useGroq ? `Groq (${config.groq.model})` : 'mock (no GROQ_API_KEY, or --mock)'}.`);
  console.log(`A speaks ${config.langA}${config.mode === 'bridge' ? `, B speaks ${config.langB}` : ''}.`);
  const noticeOn = config.aiNotice.enabled && config.mode !== 'echo';
  console.log(`AI notice: ${noticeOn ? 'on, each person hears it first in their own language (AI_NOTICE=off to turn off)' : 'off'}.\n`);
  const h = await startHarness({ config, translate, latency, costs, log: quietLog });
  try {
    const { a, b } = await h.callIn();
    show(a);
    if (b) show(b);

    if (config.mode === 'bridge' && flag('--no-answer')) {
      console.log('* B does not answer');
      await sleep(300);
      await h.post(`/b-status?peer=${a.callSid}`, { CallSid: b.callSid, CallStatus: 'no-answer' });
      await a.waitHeard(2);
      await sleep(500);
      console.log(`* Server hung up: ${h.twilioClient.updates.map((u) => `${u.sid} → ${u.status}`).join(', ')}`);
      return;
    }

    if (b) { await sleep(300); console.log('* B answers'); await b.connect(); }
    await sleep(200);
    await h.bridge.settle();
    const phones = { a, b };

    if (flag('--interactive')) return await interactive(h, phones);

    const bridged = config.mode === 'bridge';
    const listener = (who) => (bridged ? phones[who === 'a' ? 'b' : 'a'] : phones.a);
    // Says a line and waits until the listener has heard its translation.
    const speak = async (who, text) => {
      const l = listener(who);
      const n = l.heard.length;
      console.log(`\n${who.toUpperCase()} says: ${text}`);
      phones[who].say(text);
      await l.waitHeard(n + 1, 20000);
    };
    for (const [who, text] of bridged ? SCRIPT : SCRIPT.filter(([w]) => w === 'a')) await speak(who, text);

    if (bridged) {
      console.log('\n* Both talk at the same time');
      const [na, nb] = [a.heard.length, b.heard.length];
      a.say('सुनिए, एक और बात थी।');
      b.say('By the way, one more thing.');
      await Promise.all([a.waitHeard(na + 1), b.waitHeard(nb + 1)]);

      console.log('\n* A talks over a long translation while it is playing to A');
      const n = a.heard.length;
      b.say('Let me tell you the whole story about what happened at the office this morning, it is quite a long one.');
      await new Promise((r) => a.once('token', r)); // playback has started
      await sleep(80);
      a.interrupt();
      await a.waitHeard(n + 1);
      await h.bridge.settle();

      console.log('\n* B hangs up');
      const before = a.heard.length;
      b.hangUp();
      await a.waitHeard(before + 1);
      await sleep(600);
      console.log(`* Server ended A's call: ${h.twilioClient.updates.map((u) => `${u.sid} → ${u.status}`).join(', ') || 'no'}`);
    }
    report();
  } finally {
    await h.stop();
  }
}

function report() {
  const s = summarize(latency.entries);
  if (!s.turns) return;
  console.log(`\nLatency over ${s.turns} turns (${JSON.stringify(s.outcomes)}):`);
  console.log(`  prompt → first translated text: median ${s.promptToFirst.median} ms, p90 ${s.promptToFirst.p90} ms`);
  console.log(`  whole turn: median ${s.whole.median} ms`);
  if (!useGroq) console.log('  (mock translator: these numbers only show the plumbing; set GROQ_API_KEY for real ones)');
}

async function interactive(h, phones) {
  console.log('Type "a <text>" or "b <text>" to speak, "int a" / "int b" to interrupt, "hang a" / "hang b", or "quit".');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
  rl.prompt();
  for await (const line of rl) {
    const [cmd, ...rest] = line.trim().split(' ');
    const text = rest.join(' ');
    const p = phones[(cmd === 'int' || cmd === 'hang' ? text : cmd)?.toLowerCase()];
    if (cmd === 'quit') break;
    else if (!p) console.log('  ?');
    else if (cmd === 'int') p.interrupt();
    else if (cmd === 'hang') p.hangUp();
    else p.say(text);
    await h.bridge.settle();
    await sleep(50);
    rl.prompt();
  }
  rl.close();
  report();
}

main().catch((err) => { console.error(err); process.exitCode = 1; });

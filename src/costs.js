// What each call used, and what it cost. While a call runs, its conversation collects usage:
// seconds per leg, Groq tokens, audio seconds sent to the recognizer and characters voiced. When
// every leg has hung up (and the after-call summary is written), one line goes to logs/costs.jsonl.
// No phone numbers are kept. `npm run cost-report` prices the lines with rates from cost-rates.json.
//
// These are the server's own measurements. Twilio, Groq and Sarvam bills are what counts; compare
// them after the first real calls and fix the rates.
const fs = require('fs');
const path = require('path');

function newUsage() {
  return {
    llm: { requests: 0, missing: 0, promptTokens: 0, completionTokens: 0 },
    stt: { seconds: 0 },
    tts: { chars: 0, seconds: 0 },
  };
}

// u: { promptTokens, completionTokens }, or null when the request ended before Groq sent its usage
// (cut off by barge-in or a timeout). Those are counted in `missing`, so an undercount shows.
function addLlm(usage, u) {
  if (!usage) return;
  usage.llm.requests++;
  if (!u) { usage.llm.missing++; return; }
  usage.llm.promptTokens += u.promptTokens || 0;
  usage.llm.completionTokens += u.completionTokens || 0;
}

// Groq's (OpenAI-style) usage object → { promptTokens, completionTokens }, or null.
function fromGroq(u) {
  return u ? { promptTokens: u.prompt_tokens || 0, completionTokens: u.completion_tokens || 0 } : null;
}

const secs = (ms) => Math.round(ms / 10) / 100;

// The line for one call. conv.legs[i] carries startedAt / endedAt (ms) set by the bridge.
function callRecord(conv, { pipeline, mode, model }) {
  const u = conv.usage ?? newUsage();
  return {
    ts: new Date().toISOString(), call: conv.id, pipeline, mode, model,
    legs: conv.legs.map((l) => ({ role: l.role, seconds: secs((l.endedAt ?? Date.now()) - l.startedAt) })),
    llm: { ...u.llm },
    stt: { seconds: secs(u.stt.seconds * 1000) },
    tts: { chars: u.tts.chars, seconds: secs(u.tts.seconds * 1000) },
  };
}

// Called by a bridge when a leg's socket closes. Writes the call's line once every leg has ended
// and the summary (whose tokens count too) is done.
function legEnded(conv, sid, { costs, pipeline, mode, model, log = console }) {
  const leg = conv.legs.find((l) => l.sid === sid);
  if (leg && leg.endedAt == null) leg.endedAt = Date.now();
  if (!costs || conv.costed || conv.legs.some((l) => l.endedAt == null)) return;
  conv.costed = true;
  Promise.resolve(conv.summaryDone).catch(() => {})
    .then(() => costs.record(callRecord(conv, { pipeline, mode, model })))
    .catch((err) => log.error?.(`[costs] ${err.message}`));
}

function createCostLog({ file = '', log = console.log } = {}) {
  const entries = [];
  let dirReady = false;
  function record(rec) {
    entries.push(rec);
    log(`[costs] ${rec.call}: ${rec.legs.map((l) => `${l.role} ${l.seconds} s`).join(', ')}, ` +
      `${rec.llm.promptTokens}+${rec.llm.completionTokens} tokens, recognizer ${rec.stt.seconds} s, voice ${rec.tts.chars} chars`);
    if (!file) return;
    try {
      if (!dirReady) { fs.mkdirSync(path.dirname(file), { recursive: true }); dirReady = true; }
      fs.appendFileSync(file, JSON.stringify(rec) + '\n');
    } catch (err) { log(`[costs] could not write ${file}: ${err.message}`); }
  }
  return { record, entries };
}

function loadRates(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Prices one line. Twilio bills each leg per started minute: A is an inbound call, B an outbound
// one, and each leg also pays for ConversationRelay (relay) or Media Streams (stream) by the minute.
// Sarvam rates are in rupees and converted with inrPerUsd. A rate that is not set counts as 0 and
// is named in `missing`, so a cost is never quietly guessed.
function priceCall(rec, rates) {
  const missing = [];
  const rate = (obj, key, name) => {
    const v = obj?.[key];
    if (typeof v === 'number') return v;
    if (!missing.includes(name)) missing.push(name);
    return 0;
  };
  const tw = rates.twilio ?? {};
  const stream = rec.pipeline === 'stream';
  const addOnKey = stream ? 'streamUsdPerMin' : 'relayUsdPerMin';
  let minutes = 0;
  let twilio = 0;
  for (const leg of rec.legs) {
    const m = Math.ceil(leg.seconds / 60);
    minutes += m;
    const callKey = leg.role === 'B' ? 'outboundUsdPerMin' : 'inboundUsdPerMin';
    twilio += m * (rate(tw, callKey, `twilio.${callKey}`) + rate(tw, addOnKey, `twilio.${addOnKey}`));
  }
  let llm = 0;
  if (rec.llm.promptTokens || rec.llm.completionTokens) {
    const name = `groq[${JSON.stringify(rec.model)}]`;
    const m = rates.groq?.[rec.model];
    if (!m) missing.push(name);
    else llm = (rec.llm.promptTokens / 1e6) * rate(m, 'inputUsdPerM', `${name}.inputUsdPerM`)
      + (rec.llm.completionTokens / 1e6) * rate(m, 'outputUsdPerM', `${name}.outputUsdPerM`);
  }
  let stt = 0;
  let tts = 0;
  if (stream) {
    const fx = rate(rates, 'inrPerUsd', 'inrPerUsd');
    const usd = (inr) => (fx > 0 ? inr / fx : 0);
    stt = usd((rec.stt.seconds / 3600) * rate(rates.sarvam, 'sttInrPerHour', 'sarvam.sttInrPerHour'));
    tts = usd((rec.tts.chars / 10000) * rate(rates.sarvam, 'ttsInrPer10kChars', 'sarvam.ttsInrPer10kChars'));
  }
  return { minutes, usd: { twilio, llm, stt, tts, total: twilio + llm + stt + tts }, missing: missing.sort() };
}

function summarizeCosts(recs, rates) {
  const usd = { twilio: 0, llm: 0, stt: 0, tts: 0, total: 0 };
  const missing = new Set();
  let minutes = 0;
  const calls = recs.map((rec) => {
    const p = priceCall(rec, rates);
    for (const k of Object.keys(usd)) usd[k] += p.usd[k];
    p.missing.forEach((m) => missing.add(m));
    minutes += p.minutes;
    return { rec, price: p };
  });
  return {
    calls: recs.length, minutes, usd, missing: [...missing], perCall: calls,
    perCallUsd: recs.length ? usd.total / recs.length : 0,
    perMinuteUsd: minutes ? usd.total / minutes : 0,
  };
}

module.exports = { newUsage, addLlm, fromGroq, callRecord, legEnded, createCostLog, loadRates, priceCall, summarizeCosts };

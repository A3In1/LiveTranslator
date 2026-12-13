// The text both people get after the call: one or two lines in their own language, such as
// "Gate 2, flat 1204, OTP 4821. Call on arrival." Numbers go through the guard, so they come out
// exactly as they were said, and any the writer leaves out are added at the end.
const fs = require('fs');
const path = require('path');
const { protect, restore } = require('./guard');
const { base } = require('./phrases');
const { lazyGroqClient, modelOptions } = require('./groq');
const { maskNumbers } = require('./util');
const { fromGroq, addLlm } = require('./costs');
const { mockUsage } = require('./translator');

const LANG_NAMES = { en: 'English', hi: 'Hindi (Devanagari script)', kn: 'Kannada (Kannada script)', ta: 'Tamil', te: 'Telugu', bn: 'Bengali', mr: 'Marathi', ja: 'Japanese' };
const langName = (l) => LANG_NAMES[base(l)] || l;

const SUMMARY_SYSTEM = (lang) => `You write the text message a person gets after a short phone call, usually between a delivery or cab driver and a customer.
Write at most two short lines in ${langName(lang)}. Say only what was agreed or asked: where, when, what to do on arrival, any code.
Tokens like [#1] stand for exact numbers: copy each one unchanged. No greeting, no sign-off, no quotes.`;

function transcript(conv) {
  return conv.lines.map((l) => `${l.role} (${l.lang || 'unknown language'}): ${l.text}`).join('\n');
}

// complete(messages, signal, { onUsage }) -> Promise<string>. Groq's chat API, not streamed.
// onUsage gets the tokens used (or null if the request failed), for cost tracking.
function createGroqCompleter({ apiKey, model, reasoningEffort = 'low', client } = {}) {
  const groq = lazyGroqClient(apiKey, client);
  return async function complete(messages, signal, { onUsage } = {}) {
    const body = { model, temperature: 0.2, messages, ...modelOptions(model, reasoningEffort) };
    let res = null;
    try {
      res = await groq().chat.completions.create(body, { signal });
      return res.choices?.[0]?.message?.content?.trim() || '';
    } finally { onUsage?.(fromGroq(res?.usage)); }
  };
}

// Offline stand-in: lists the numbers that were said, tagged with the language.
function createMockCompleter() {
  return async function complete(messages, signal, { onUsage } = {}) {
    const lang = messages[0].content.match(/in (\w+)/)?.[1] || '';
    const tokens = [...new Set(messages[1].content.match(/\[#\d+\]/g) || [])];
    const out = `[${lang} summary] ${tokens.length ? `Details: ${tokens.join(', ')}.` : 'No details.'}`;
    onUsage?.(mockUsage(messages.map((m) => m.content).join('\n'), out));
    return out;
  };
}

async function summarize(conv, lang, complete, { timeoutMs = 15000, onUsage } = {}) {
  const { text, items } = protect(transcript(conv));
  const out = await complete([
    { role: 'system', content: SUMMARY_SYSTEM(lang) },
    { role: 'user', content: `The call:\n${text}` },
  ], AbortSignal.timeout(timeoutMs), { onUsage });
  return restore(out, items, lang, { mode: 'written' });
}

// onCallEnd(conv) writes a summary for each person in their language, logs it, and texts it to
// them when SMS_SUMMARY is on. conv: { id, legs: [{ role, num, lang }], lines: [{ role, lang, text }] }
// logText: print the summary itself to the console. Off by default: summaries hold addresses and codes.
function createSummarizer({ complete, sendSms, enabled = true, sms = false, file = '', log = console, onSummary, logText = false } = {}) {
  async function onCallEnd(conv) {
    if (!enabled || !conv.lines.length) return [];
    const out = [];
    for (const leg of conv.legs) {
      const lang = leg.lang;
      if (!lang) continue;
      let text;
      try { text = await summarize(conv, lang, complete, { onUsage: (u) => addLlm(conv.usage, u) }); } catch (err) {
        log.error?.(`[summary] ${leg.role}: ${err.message}`);
        continue;
      }
      if (!text) continue;
      const rec = { ts: new Date().toISOString(), call: conv.id, role: leg.role, lang, text, sms: 'off' };
      if (sms && leg.num && sendSms) {
        try { await sendSms(leg.num, text); rec.sms = 'sent'; } catch (err) {
          // Twilio's error text can name the phone number; the log and the file must not.
          rec.sms = `failed: ${maskNumbers(err.message)}`;
          log.error?.(`[summary] SMS to ${leg.role} failed: ${maskNumbers(err.message)}`);
        }
      } else if (sms) rec.sms = 'no number';
      log.log?.(`[summary] ${leg.role} (${lang}, SMS ${rec.sms})${logText ? `: ${text}` : ''}`);
      if (file) {
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          fs.appendFileSync(file, JSON.stringify(rec) + '\n', { mode: 0o600 }); // only this user can read it
        } catch (err) { log.error?.(`[summary] ${err.message}`); }
      }
      onSummary?.(rec);
      out.push(rec);
    }
    return out;
  }
  return { onCallEnd };
}

module.exports = { createSummarizer, createGroqCompleter, createMockCompleter, summarize };

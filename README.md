# Live Translator (MVP)

Two people who speak different languages talk over ordinary phone calls, with a live translator in the middle.
Person A calls a Twilio number, the server dials person B, and each person hears the other in their own language.
There are two ways to run it, set with `PIPELINE` in `.env`:

- **`relay`** (default, the first build): Twilio ConversationRelay turns speech into text and text into speech, Groq translates.
- **`stream`**: Twilio Media Streams carries the raw call audio; Sarvam hears it (Saaras v4) and speaks the translation (Bulbul v4 Flash), Groq gpt-oss-20b translates clause by clause while the person is still talking. Numbers and OTPs are kept exact, each phone number's language is remembered after the first call, and both people get a summary afterwards. Details, delay estimates and the first phone test: [docs/STREAMING.md](docs/STREAMING.md).

```
relay:  A's phone ⇄ Twilio (STT/TTS) ⇄ server ⇄ Groq ⇄ server ⇄ Twilio (STT/TTS) ⇄ B's phone
stream: A's phone ⇄ Twilio audio ⇄ server: Sarvam STT → clauses → Groq → Sarvam TTS ⇄ Twilio audio ⇄ B's phone
```

Everything except the live phone call can be tested on your computer today, with no accounts: see [Test without Twilio](#test-without-twilio).
The plan and what each phase proves are in [docs/PLAN.md](docs/PLAN.md). For the real phone test, run `bash scripts/phone-test.sh`: a step-by-step wizard for the accounts, `.env`, each phase and a results file ([docs/PHONE_TEST.md](docs/PHONE_TEST.md)). Ideas for after the MVP are in [docs/NEXT_STEPS.md](docs/NEXT_STEPS.md).

## Test without Twilio

Needs Node.js 22 or newer.

```bash
npm install
npm test                                # all tests, offline: both pipelines, webhooks, full calls over real sockets
npm run simulate                        # a scripted Hindi ⇄ English call between two fake phones
npm run simulate -- --interactive       # type what A or B says yourself
npm run simulate -- --mode echo         # phase 1, one caller hears their words read back
npm run simulate -- --mode single       # phase 2, one caller hears their words translated
npm run simulate -- --no-answer         # B never picks up
npm run simulate:stream                 # streaming pipeline: Hindi ⇄ Kannada call over fake Media Streams
```

The simulator runs the real server with a fake Twilio client. Two fake phones send the same WebSocket messages ConversationRelay sends (`setup`, `prompt`, `interrupt`) and print what each person would hear.

Without a Groq key it uses a mock translator that just tags each line, like `[hi-IN→en-US] नमस्ते`.
With `GROQ_API_KEY` set in `.env`, the same commands use real Groq translation, so you can check translation quality and model latency before you have Twilio credits.
`npm run simulate:stream` streams 8 kHz audio in real time through the `/media` path and uses Sarvam when `SARVAM_API_KEY` is set (see [docs/STREAMING.md](docs/STREAMING.md)).

## What you need to set up for the phone test

The quickest way is the wizard, `bash scripts/phone-test.sh` ([docs/PHONE_TEST.md](docs/PHONE_TEST.md)). It does all of the steps below and the phases after them. To do it by hand:

1. **Twilio account, upgraded to paid.** A trial account can only call verified numbers and plays a trial message on every call.
2. **A Twilio phone number** with Voice capability.
3. **Turn on ConversationRelay.** In the Twilio Console, accept the *Predictive and Generative AI/ML Features Addendum* (Voice → Settings → General).
4. **Calling India?** Enable India in Voice → Settings → Geo Permissions. Some Indian carriers hide or block caller ID from international numbers, so make one test call to B's number early.
5. **Groq API key** from console.groq.com.
5b. **For `PIPELINE=stream`: a Sarvam API key** from dashboard.sarvam.ai. Step 3 (ConversationRelay) is then not needed.
6. **ngrok**: install it, then `ngrok config add-authtoken <token>`.
7. **`.env`**: `cp .env.example .env`, then fill in your values. `.env` is ignored by git; never commit it.

Then check everything without placing a call:

```bash
npm run check
```

It confirms each setting is filled in, translates one Hindi sentence through Groq, checks that the Twilio number belongs to your account and points at your server, and tells you if the account is still a trial.

## Run it on real phones

```bash
ngrok http 3000              # copy the host, e.g. abcd-1234.ngrok-free.app, into PUBLIC_HOST in .env
npm start
```

In the Twilio Console, open your number → Voice Configuration → "A call comes in" → Webhook → `https://<PUBLIC_HOST>/voice` (HTTP POST). `npm run check` confirms this is right.

Go through the phases in order by changing `MODE` in `.env` and restarting:

| MODE | What happens when you call the number | What it proves |
|---|---|---|
| `echo` | You hear your own words read back | Twilio's speech recognition and voice work for your language and accent |
| `single` | You hear your words translated into `LANG_B` | Translation quality and delay on one call |
| `bridge` | B's phone rings; once B answers you talk to each other | The full two-person translated call |

The ngrok host changes every time ngrok restarts. When it does, update `PUBLIC_HOST` and the Twilio webhook.

## Measuring delay (phase 5)

Every translated line is logged as it happens, for example
`[latency] turn 3 hi-IN>en-US ok: wait 0 ms, first token 410 ms, prompt→first audio text 412 ms, whole turn 980 ms`,
and appended to `logs/latency.jsonl`. After a test call:

```bash
npm run latency-report
```

prints the median and 90th percentile per direction and whether the median is under the 1.5 s target. Twilio's own wait for the end of speech and the start of the voice come on top, so also time a few turns by ear.

### What a call costs

When every leg of a call has hung up, the server appends one line to `logs/costs.jsonl` (`COST_LOG`, empty = off): seconds per leg, Groq requests and tokens (translations and summaries), audio seconds sent to Sarvam's recognizer and characters sent to its voice. No phone numbers are kept. Then:

```bash
npm run cost-report                               # every call in logs/costs.jsonl
npm run cost-report -- --since 2026-12-20T10:00   # only calls after a time
npm run cost-report -- --rates my-rates.json      # other rates (or COST_RATES=...)
```

prints each call's cost in Twilio, Groq and Sarvam, the total, and the average per call and per billed leg-minute. Twilio legs are priced per started minute. The rates are in `cost-rates.json`. They are rough estimates from public price pages, so replace them with what your bills show after the first real calls. A rate that isn't set is named in the report rather than guessed. With `IVR=on`, the time a caller spends in the keypad menu comes before their leg connects, so it isn't counted (Twilio still bills it). `npm run simulate -- --costs FILE` (and `simulate:stream`) write the same lines for fake calls.

## How it behaves

- **AI notice first.** As each person's call connects, they hear "This call is translated by AI." in their own language (Hindi: "इस कॉल का अनुवाद AI कर रहा है।") before anything else. It is one short line, and talking over it does not cut it off. Whatever they say while it plays is still translated for the other person, and anything for them plays right after it. It is not repeated if the call reconnects, and echo mode skips it. See [Change the AI notice](#change-the-ai-notice).
- **Both can talk at once.** Each person is on their own call, so the call is full duplex. Lines for one listener play in the order they were said, never mixed together.
- **Interruptions.** If you talk while a translation is playing to you, Twilio stops the playback and the server stops generating the rest of it.
- **Tone.** The translator is told to keep politeness (aap/tu), emotion and intent, translate idioms by meaning and cope with Hinglish. It sees the last 6 lines of the conversation as context.
- **Slow translation.** If nothing has come back after 1.5 s, the listener hears "one moment". After 8 s the speaker is asked to say it again.
- **Errors.** If Groq fails, the speaker hears "sorry, please say that again" and the call carries on.
- **Hang-ups.** When one person hangs up, the other hears that the call has ended and is disconnected. If B doesn't answer, A is told and the call ends. If A hangs up while B's phone is ringing, B's call is cancelled.
- **System messages** are written out in English and Hindi so they play instantly. Other languages get them translated once by Groq and cached, falling back to English.
- **Security.** Twilio webhooks must carry a valid Twilio signature. The WebSocket only accepts call legs started by this server's own TwiML, which carries a one-time token, and refuses a handshake with a wrong Twilio signature, so nobody else can use your Groq or Sarvam key through it. Calls are capped (5 at once, 30 an hour, 10 an hour per caller by default), transcripts stay out of the console, and remembered phone numbers are stored only as keyed hashes. See [SECURITY.md](SECURITY.md).

## Let callers choose (keypad menu)

With `IVR=on` (bridge mode, either pipeline) nobody needs `B_NUMBER` or a fixed `LANG_A`:

1. The caller hears "हिन्दी के लिए 1 दबाइए। For English, press 2." (the languages in `IVR_LANGS`, by default `LANG_A`,`LANG_B`; each option is said in its own language).
2. They type the other person's number and press #. A 10-digit number gets `IVR_COUNTRY_CODE` (91) in front; `00` also works for the country code.
3. The other person is dialed and the call goes on as before. The caller's choice is remembered for their number. The other person's language is the one remembered for their number, otherwise the other one of `LANG_A`/`LANG_B` (and with `PIPELINE=stream` it is detected from what they say).

A wrong key, silence or a number that can't be dialed asks again, and the third miss ends the call. The call caps and `ALLOWED_CALLERS` are checked before the menu, and the busy cap again just before dialing. Only numbers starting with `IVR_DIAL_PREFIXES` (default `+91`) are dialed, never the caller's own number or the Twilio number, so a caller can't run up international calls. The menu's lines are written in English, Hindi and Kannada. Other languages hear English.

## Try other languages

Set `LANG_A` and `LANG_B` to any language ConversationRelay supports, such as `ta-IN`, `bn-IN`, `mr-IN`, `te-IN` or `en-IN`.
Twilio picks a tuned speech-to-text and voice default for each language. To compare others, set `STT_PROVIDER`, `TTS_PROVIDER`, `SPEECH_MODEL` or `VOICE_A`/`VOICE_B` in `.env` (see the comments there).

## Change the AI notice

The notice is on by default. In `.env`:

```bash
AI_NOTICE=off                                     # no notice
AI_NOTICE_TEXT_EN=This call is translated by AI and processed by third-party services.
AI_NOTICE_TEXT_HI=इस कॉल का अनुवाद AI कर रहा है।
AI_NOTICE_TEXT_JA=この通話はAIが通訳しています。
```

`AI_NOTICE_TEXT_` followed by a two-letter language code sets the line for that language. A language without its own line gets the English one translated by Groq once and cached, and hears English if Groq is down. `LANG_A` and `LANG_B` are translated when the server starts, so the first call does not wait. Some places require telling callers that the call is processed by AI or third parties, so check what applies where you and your callers are and word the line to match.

`npm run simulate` shows the notice at the start of the call and marks it as playing in full.

## Project layout

| Path | What it is |
|---|---|
| `server.js` | Starts the server from `.env` |
| `src/app.js` | Twilio webhooks (`/voice`, `/ivr/lang`, `/ivr/number`, `/b-status`, `/health`) and the WebSocket (`/ws` or `/media`) |
| `src/ivr.js` | The keypad menu: language choice and the other person's number |
| `src/security.js`, `src/tokens.js` | WebSocket handshake signatures, call limits, one-time tokens |
| `src/queue.js`, `src/groq.js`, `src/util.js` | Helpers both pipelines share: the play queue, Groq options, safe parsing and number masking |
| `src/bridge.js` | Pairs the two call legs and routes each line, translated, to the other person |
| `src/translator.js` | Groq streaming translation and the offline mock |
| `src/phrases.js` | System messages (English, Hindi, others translated on demand) |
| `src/twiml.js` | ConversationRelay and Media Streams TwiML |
| `src/stream-bridge.js` | The streaming pipeline: audio in, clauses, translation, audio out, barge-in |
| `src/stt/`, `src/tts/` | Sarvam speech in and out over WebSockets, and offline stand-ins |
| `src/clauses.js` | Cuts live transcripts into clauses to translate early |
| `src/guard.js` | Keeps numbers, OTPs and amounts exact through translation |
| `src/directory.js`, `src/langs.js` | Each phone number's language; language codes and detection |
| `src/summary.js` | The after-call summary, optionally texted |
| `src/providers.js` | Picks real providers or stand-ins from the keys in `.env` |
| `src/media/` | mu-law audio and WAV files |
| `src/latency.js` | Per-turn timing log and summary |
| `sim/` | Fake Twilio client and fake phones used by the simulator and tests |
| `scripts/` | `simulate`, `simulate-stream`, `make-clips`, `check`, `latency-report`, `cost-report`, and `phone-test.sh` (the phone-test wizard) |
| `test/` | Automated tests |
| `.github/workflows/ci.yml` | Runs `npm ci && npm test` on Node 22 and 24 for every pull request and push to `main` |
| `AGENTS.md` | How to work on this repo (for people and coding agents) |

## Not built yet

More than two people, voice cloning, call recording, a database and a dashboard. See [docs/NEXT_STEPS.md](docs/NEXT_STEPS.md).

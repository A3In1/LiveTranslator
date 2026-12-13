# Plan and status

This is the MVP plan, matched against what the code does now. The goal is to prove that two people speaking different languages (for example Hindi and English) can talk over ordinary phone calls with a live translator in the middle, with a delay they can live with.

## Design in one paragraph

Two separate Twilio calls, not one shared call: A calls the Twilio number, the server dials B. Each call runs Twilio ConversationRelay, which does speech-to-text, text-to-speech and barge-in, and talks to our server over a WebSocket as text. The server pairs the two WebSockets and, for every finished sentence from one person, streams a Groq translation to the other person's call as it is generated, so the voice starts on the first words.

## What changed from the first plan

| First plan | Now | Why |
|---|---|---|
| Groq model `llama-3.3-70b-versatile` | `openai/gpt-oss-120b` with low reasoning effort (set `GROQ_MODEL` to change) | Groq shut the Llama 3.3 70B model down and lists gpt-oss-120b as its replacement |
| Google speech-to-text and voice forced on both calls | Twilio's per-language defaults, with `STT_PROVIDER`, `TTS_PROVIDER`, `SPEECH_MODEL` and voices as optional overrides | Twilio tunes a provider, voice and model per language; forcing Google with no voice can give a mismatched voice |
| One `server.js` | Small modules under `src/`, same behaviour | So each part can be tested without Twilio |
| Phases 1 and 2 by editing the code | `MODE=echo`, `single` or `bridge` in `.env` | Each phase can be re-run on a phone at any time |
| System messages translated by the LLM | English and Hindi written out; other languages translated once and cached | They play instantly and still work when Groq is down |
| `/ws` open to anyone | One-time token per call leg | Nobody else can use the Groq key through the WebSocket |

## Phases

| Phase | Status | How to check it |
|---|---|---|
| 0. Setup | Done in code. Accounts are yours to create | `npm run check` |
| 1. One leg talks back | Done (`MODE=echo`) | Simulator and tests now; phone once Twilio is ready |
| 2. One leg translates | Done (`MODE=single`), streaming, tone prompt, 6 lines of context, timings | Same |
| 3. Two legs bridged | Done (`MODE=bridge`) | Same |
| 4. Interruptions and robustness | Done: interrupt stops generation, overlapping lines queued in order, Groq errors and timeouts ask the speaker to repeat, "one moment" filler, B not answering, either side hanging up, B cancelled if A hangs up first, reconnects keep the conversation | Same |
| 5. Feasibility report | Logging and report done (`logs/latency.jsonl`, `npm run latency-report`). The live test with real speakers is the one step left | `bash scripts/phone-test.sh` ([PHONE_TEST.md](PHONE_TEST.md)) |

## Next build: the streaming pipeline (`PIPELINE=stream`)

The architecture chosen in the pitch doc (Sarvam speech in and out, Groq gpt-oss-20b clause by clause, Twilio Media Streams) is built alongside the relay pipeline above, which stays as the fallback. Its four phases:

| Phase | Status |
|---|---|
| 1. Media Streams path: audio in and out over `/media`, Sarvam recognizer and voice, one-time tokens, echo mode | Built, tested with stand-ins and a fake Sarvam server |
| 2. Clause-by-clause translation, barge-in with `clear`, per-stage delay log | Built, tested with stand-ins |
| 3. Exact numbers and OTPs, each number's language remembered (detected from the first words), after-call summary (SMS off by default) | Built, tested |
| 4. Real-provider tuning and the phone test | Needs the Sarvam and Groq keys and a Twilio line: see [STREAMING.md](STREAMING.md) |

## Tested so far, without Twilio

- Automated tests (`npm test`, offline): both pipelines, the bridge in all three modes, interruption, ordering, errors, timeout, filler, hang-ups, no answer, token checks, Twilio webhook signatures, TwiML, the Groq request (with a fake Groq client), the latency summary, and a full call over real HTTP and WebSockets.
- The simulator plays a scripted Hindi ⇄ English call, including Hinglish, both people talking at once, an interruption and a hang-up.
- Not tested: real Twilio speech recognition and voices, real Groq output and delay (no key was available), and real phone networks.

## Phone test checklist (the step left for you)

Run `bash scripts/phone-test.sh`. The wizard walks you through the accounts, `.env`, `npm run check` and the phases below, and writes your notes and the latency report to `logs/phone-test-*.md`. See [PHONE_TEST.md](PHONE_TEST.md). By hand:

Before you start: `npm run check` shows no ✗, ngrok and `npm start` are running.

1. `MODE=echo`: call the number, speak Hindi. You should hear your own words. Note any words it gets wrong.
2. `MODE=single`: speak Hindi, hear English. Note how long it takes and whether the meaning is right.
3. `MODE=bridge`: call from phone A, answer on phone B, and hold a normal conversation for a few minutes.
4. Both talk at the same time. Cut the other person off mid-translation.
5. A fast speaker, a strong accent, and code-mixed Hinglish ("actually mujhe thoda late ho jayega").
6. A regional language: set `LANG_A=ta-IN` (or `bn-IN`, `mr-IN`) and repeat steps 1 to 3.
7. Reject the call on phone B, and let it ring out. A should be told and disconnected.
8. Hang up on each side in turn. The other side should be told and disconnected.
9. Run `npm run latency-report`. The pass mark is a median under about 1.5 s from the end of speech to the start of the translation, plus both people understanding each other.

Write down, for each language pair: median delay, how often a line had to be repeated, and which words or kinds of speech failed. That decides whether this approach is good enough or whether to move to raw Media Streams or a different speech provider (see NEXT_STEPS.md).

## Known risks

- Real delay will be about 1 to 2 s per turn: fine for a conversation, not simultaneous-interpreter speed.
- Speech recognition for some regional languages and code-mixed speech may be weak. This is the main thing the phone test checks.
- Cost per minute covers both call legs, speech recognition and voice on both, and the LLM.
- Calls to Indian numbers from a non-Indian Twilio number may show no caller ID, and some carriers may block them.

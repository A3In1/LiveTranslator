# Streaming pipeline (Sarvam + Groq over Twilio Media Streams)

`PIPELINE=stream` replaces Twilio's own speech services with Sarvam, and translates while the person is still talking.
`PIPELINE=relay` (the default) is the first build, with Twilio ConversationRelay, and stays as the fallback and first demo.

```
A's phone ⇄ Twilio <Stream> (8 kHz mu-law, both ways) ⇄ server /media
   server: Sarvam Saaras v4 (speech → text, streaming) → clauses → number guard → Groq gpt-oss-20b
           → Sarvam Bulbul v4 Flash (text → 8 kHz mu-law speech) → back down the other person's stream
```

## What happens on a call

1. A calls the Twilio number. `/voice` answers with `<Connect><Stream url="wss://PUBLIC_HOST/media">`, a one-time token and A's number, and dials B the same way.
2. Each leg opens a Sarvam recognizer and a Sarvam voice socket as soon as its stream starts, so the first sentence does not wait for a handshake.
3. **Languages, no menu.** A number heard before is looked up in `data/directory.json` (which stores each number only as a keyed hash, never the number itself). An unknown number is recognized with the language on "auto"; the first words decide (Hindi, Kannada or English by default, `DETECT_LANGS`), and the language is saved for that number. Until then, what that person hears uses `LANG_A`/`LANG_B`.
4. **Clause by clause.** Sarvam sends partial transcripts while the person talks. The words that have stopped changing are cut into clauses (at a comma or a joining word like "और", "ಆದರೆ", "and", once there are at least `CLAUSE_MIN_WORDS` words), and each clause is translated and spoken straight away. The rest is sent when Sarvam says the sentence is finished.
5. **Exact numbers.** Before translation every number is swapped for a placeholder (`[#1]`), so the model can't change it. After translation it is put back: OTPs, flat numbers and phone numbers digit by digit in the listener's language ("एक दो शून्य चार"), times and amounts as written (10:30, ₹1,500). If the model drops a number it is added at the end.
6. **Talking over it.** If the listener starts talking while a translation plays, the server tells Twilio to `clear` its buffer and stops generating. The rest of that translation is skipped. The AI notice at the start always plays in full.
7. **Hang-up.** The other person hears a goodbye, then their call is ended. Each person gets a short summary in their own language, with numbers copied exactly. It is saved to `logs/summaries.jsonl` (no phone numbers) and texted only if `SMS_SUMMARY=on`.

## Delay: what was measured and what is estimated

Measured locally with stand-ins (`npm run simulate:stream -- --mock`), so these show the pipeline's own overhead, not the providers':

| Stage | Simulator (stand-ins) |
|---|---|
| First clause cut before the speaker stops | 0.6 to 2.8 s early, on sentences with a comma or "and" |
| End of speech → first translated audio | often negative: the listener is already hearing the first clause |
| End of speech → last clause's audio | about 1.1 s (500 ms silence wait + set stand-in delays) |
| Server overhead per clause | under 10 ms |

Expected with the real providers (estimates from their published numbers, not measured; `npm run check` and a real call will give real ones):

| Stage | Estimate |
|---|---|
| Sarvam recognizer: pause that ends a sentence (`SARVAM_SILENCE_MS`) | 500 ms |
| Sarvam final transcript after that | 150 to 300 ms |
| Groq gpt-oss-20b, one clause | 150 to 400 ms (from India to Groq's US region adds about 250 ms) |
| Sarvam Bulbul v4 Flash, first audio | 200 to 400 ms |
| Twilio and the phone network, each way | 100 to 300 ms |
| **End of speech → listener hears the last clause start** | **about 1.2 to 1.8 s** |

On longer sentences the listener hears the first clauses before the speaker has finished, so the felt delay is shorter than the last row.

## What is not tested yet

- **Real Sarvam.** The clients follow Sarvam's docs (Dec 2026) and are tested against a local stand-in server, but have never talked to Sarvam itself: no key was available. `npm run check` runs a quick Kannada round trip (voice → recognizer) when `SARVAM_API_KEY` is set.
- **Real Groq** with placeholders: the prompt asks the model to keep `[#1]` as is, and the guard fixes it if not, but translation quality with gpt-oss-20b on Hindi ⇄ Kannada needs a listen.
- **Twilio's side** of Media Streams: `clear`, `mark` echoes, audio pacing and India calling. Tested against a fake phone that follows Twilio's documented protocol.
- **Language detection** on real speech, especially Hinglish and short first words ("hello").
- The **Kannada system lines** (notice, "please wait", goodbye) were written without a native speaker: worth a check.
- **SMS** summaries to Indian numbers (DLT registration rules may apply). Off by default.

## Try it locally

```bash
npm run simulate:stream                   # the demo call, stand-ins or real providers from .env
npm run simulate:stream -- --barge-in     # B talks over a translation
npm run simulate:stream -- --no-clauses   # whole sentences only, to hear the difference in delay
npm run simulate:stream -- --save logs/heard   # WAV files of what each phone heard
npm run make-clips                        # real Hindi/Kannada recordings with Sarvam's voice (needs the key)
```

Without recordings the fake phones play synthetic "speech-shaped" audio, which only the stand-in recognizer understands. With `SARVAM_API_KEY`, run `npm run make-clips` first (or put your own recordings in `sim/clips/`) so Sarvam hears real words.

## First phone test

`bash scripts/phone-test.sh` with `PIPELINE=stream` runs these steps for you and saves the results ([PHONE_TEST.md](PHONE_TEST.md)). By hand:

1. Add to `.env`: `PIPELINE=stream`, `SARVAM_API_KEY`, `GROQ_API_KEY`, and the Twilio settings from the README. Leave `SMS_SUMMARY=off` for now.
2. `npm run check`: it should show the Sarvam round trip and a Groq translation, each with its timing.
3. `npm run simulate:stream` with the keys (after `npm run make-clips`): the same call with real speech recognition, translation and voices, before spending Twilio credit.
4. `ngrok http 3000`, put the host in `PUBLIC_HOST`, `npm start`, point the Twilio number's voice webhook at `https://PUBLIC_HOST/voice`. No ConversationRelay addendum is needed for this pipeline.
5. Call with `MODE=echo` first: you should hear your own words read back in a Sarvam voice. That proves the audio path both ways.
6. Then `MODE=bridge` with `B_NUMBER` set: speak in Hindi, the other phone hears Kannada. Try a flat number and an OTP, talk over a translation, then hang up.
7. `npm run latency-report` shows the delay per stage from `logs/latency.jsonl`.
8. If anything goes wrong on the call, set `PIPELINE=relay` and restart: the first build works as before.

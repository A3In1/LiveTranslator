# Phone test runbook

The last MVP step is a real call on real phones. Only you can run it: it needs your accounts and two phones. A wizard walks you through every step:

```bash
bash scripts/phone-test.sh
```

It clears the screen for each of its 16 steps, opens the right web pages, saves what you paste into `.env`, and writes your results to `logs/phone-test-<date>-<time>.md`. Stop it any time with Ctrl-C. When you run it again, press Enter to keep each value already saved. Re-run it whenever the ngrok address changes, or to test the other pipeline.

## Before you start

- Node.js 22 or newer, and [ngrok](https://ngrok.com/download).
- Two phones: **A** calls the Twilio number, **B** is dialed by the server.
- Three terminal windows: the wizard, `ngrok http 3000`, and `npm start`.
- About an hour, and some credit on Twilio, Groq and (for `PIPELINE=stream`) Sarvam.

## Keys stay on your computer

The wizard writes keys only to `.env` (file mode 600, git-ignored), and hides them as you type. The ngrok authtoken goes to ngrok's own config file. Never commit `.env` or paste it anywhere. The results file holds no keys or phone numbers, so you can share it, as long as you didn't type a number into a note.

## The steps

| # | Step | What you do | Saved to `.env` |
|---|---|---|---|
| 1 | Before you start | The wizard checks Node and ngrok, runs `npm ci` if needed, and creates `.env` from `.env.example` | — |
| 2 | Twilio account | Upgrade from trial (a trial only calls verified numbers and plays a message). Copy the Account SID and Auth Token from the console home page | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` |
| 3 | Number and India | Buy a number with Voice. Voice → Settings → Geo Permissions → tick India | `TWILIO_NUMBER` |
| 4 | Pipeline | Pick `relay` or `stream`. For relay, accept the *Predictive and Generative AI/ML Features Addendum* (Voice → Settings → General) | `PIPELINE` |
| 5 | Groq | console.groq.com/keys → Create API Key | `GROQ_API_KEY` |
| 6 | Sarvam (stream only) | dashboard.sarvam.ai → API keys | `SARVAM_API_KEY` |
| 7 | Who talks to whom | Both languages, phone B's number, and phone A's number as the only allowed caller. SMS summaries and the keypad menu stay off | `LANG_A`, `LANG_B`, `B_NUMBER`, `ALLOWED_CALLERS`, `SMS_SUMMARY=off`, `IVR=off` |
| 8 | ngrok | Add your authtoken once, run `ngrok http 3000`. The wizard reads the host from ngrok | `PUBLIC_HOST` |
| 9 | Webhook and check | Number → Voice Configuration → "A call comes in" → Webhook → `https://<PUBLIC_HOST>/voice`, HTTP POST. Run `npm start`. The wizard runs `npm run check` until it shows no ✗ | — |
| 10 | Dry run (optional) | A scripted call through real Groq (and Sarvam) with no phone and no Twilio credit | — |
| 11 | Phase 1: echo | Call from A and speak. You hear your own words back. Proves speech recognition and the voice (and, for stream, the audio path both ways) | `MODE=echo` |
| 12 | Phase 2: single | Call from A, speak `LANG_A`, hear `LANG_B`. Check meaning, delay and numbers | `MODE=single` |
| 13 | Phase 3: bridge | A calls, B rings and answers. Talk for a few minutes, talk over each other, interrupt, speak fast and in Hinglish, say a flat number and an OTP, then hang up on A. Asks first, because it places a second call | `MODE=bridge` |
| 14 | Failures | B rejects, B rings out, B hangs up, A hangs up while B rings. Each time the other side should be told and disconnected | — |
| 15 | Another language (optional) | Phase 2 again with a regional language for A (`ta-IN`, `bn-IN`, `mr-IN`, `kn-IN`), then `LANG_A` is put back | `LANG_A` (put back after) |
| 16 | Results | Adds `npm run latency-report` for this session only, asks for your verdict, and shows the results file | — |

At each phase the wizard saves `MODE`, asks you to restart `npm start`, and checks `https://<PUBLIC_HOST>/health` to make sure the server is running that mode before you call.

## Pass mark

A median under about **1.5 s** from end of speech to the translation (`npm run latency-report`), and both people understanding each other. Twilio and the phone network add their own delay on top of the logged numbers, so also time a few turns by ear.

## Results template

The wizard fills this in for you. Copy it by hand if you test without the wizard.

````markdown
# Phone test results, YYYY-MM-DD

- Pipeline: relay | stream
- Languages: A hi-IN, B en-US
- Groq model: (default, or GROQ_MODEL)
- Started (UTC): YYYY-MM-DDTHH:MM:SSZ

## Phases

### Phase 1: echo (hi-IN)
- Did you hear your words back? (yes/no)
- Words or names it got wrong:
- How did the voice sound?

### Phase 2: single (hi-IN → en-US)
- Was the meaning right? (mostly/sometimes/rarely)
- Delay by ear (seconds):
- Numbers kept exactly? (yes/no)
- Lines that came out wrong:

### Phase 3: bridge (hi-IN ⇄ en-US)
- Did B ring, and did it show a caller ID? (yes/no)
- Could you understand each other? (yes/mostly/no)
- How often did a line have to be repeated? (e.g. 2 of 20)
- Talking at once / interrupting: what happened?
- Fast speech, accent, Hinglish: what failed?
- Numbers and OTP heard exactly? (yes/no)
- Hang-up: was B told and disconnected?

### Phase 3b: failures
- B rejects / B rings out / B hangs up / A hangs up while B rings: ok, or what happened

### Another language: single (ta-IN → en-US)
- Was the meaning right? / Delay by ear / Words or kinds of speech that failed

## Delay (npm run latency-report -- --since <Started>)
```
(paste the report)
```

### Verdict
- Good enough to keep this approach? (yes/no/unsure)
- The biggest problem you heard:
- Anything else:
````

Write one results file per pipeline and language pair. Together they decide whether to keep the approach, tune it (see [NEXT_STEPS.md](NEXT_STEPS.md)), or switch pipelines.

## If something goes wrong

- **`npm run check` shows ✗**: re-run the wizard and fix that value, then restart `npm start`.
- **The call says an application error occurred**: the webhook doesn't point at the current ngrok host, or `npm start` isn't running. Re-run the wizard (step 8 updates `PUBLIC_HOST`) and fix the webhook.
- **B never rings**: check Geo Permissions for B's country. Some Indian carriers block calls from non-Indian caller IDs.
- **You hear "the translator is not available right now"**: a call cap was hit, or the caller isn't in `ALLOWED_CALLERS`.
- **The stream pipeline misbehaves**: set `PIPELINE=relay` and restart. The first build works as before.

## When you're done

Stop `ngrok` and `npm start` (Ctrl-C). While they run, your number answers calls. To share your results, paste `logs/phone-test-*.md` into a ticket.

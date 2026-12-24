# AGENTS.md

How to work on LiveTranslator, for people and coding agents. Read [README.md](README.md) for what the service does and [SECURITY.md](SECURITY.md) before changing anything that touches calls, sockets, numbers or logs.

## Stack

- Node.js 22 or newer, plain CommonJS JavaScript, no build step and no linter.
- Express 5, ws 8, twilio 6, groq-sdk. Sarvam is called over its WebSocket/HTTP APIs.
- No database. `data/directory.json` (keyed hashes of phone numbers) and `logs/*.jsonl` live on disk and are git-ignored. Call state is in memory, so it runs as one instance.
- Two pipelines, picked with `PIPELINE`: `relay` (default, `src/bridge.js`) and `stream` (`src/stream-bridge.js`). A change to shared behaviour usually needs a test in both.

## Commands

```bash
npm ci && npm test        # all tests, offline (fake Twilio, Groq, Sarvam), about 40 s. CI runs this on Node 22 and 24
npm audit --audit-level=high      # CI fails on any high or critical advisory
node --test test/config.test.js   # one file
npm run simulate          # scripted relay call between two fake phones, offline
npm run simulate:stream   # scripted stream call over fake Media Streams, offline
npm run check             # checks the REAL accounts in .env; places no calls. Never in CI or tests
```

## Rules

- Tests must stay offline: use `sim/` (fake Twilio, fake phones) and the mock translator/speech from `src/providers.js` with `allowMocks`. No test may need a key or reach the network.
- Every behaviour change gets a test; run `npm test` before opening a PR.
- Never commit `.env`, keys, auth tokens, real phone numbers, `data/` or `logs/`. Use `+91 99000 000xx`-style fake numbers in tests. Mask numbers in log text with `maskNumbers` (`src/util.js`).
- Keep the safe defaults (pinned in `test/config.test.js`): SMS summaries off, transcripts not logged, call and socket caps on, Twilio signature checked. Turning one off by default is a `one-way` change.
- New settings go in `src/config.js` and `.env.example` together.
- Keep the README's command list and file table up to date when you add a script or a top-level file.

## Merge danger for this repo

| Call | Here that means |
|---|---|
| `two-way-small` | tests, docs, CI, refactors, bug fixes, new settings that are off by default, minor dependency updates |
| `two-way-wide` | what callers hear (phrases, AI notice, voices), translation prompts, delay-sensitive changes to either pipeline |
| `one-way` | anything that dials, texts or bills (caps, IVR dial prefixes, `ALLOWED_CALLERS`, SMS), webhook/WebSocket auth and signatures, what personal data is stored, sent to Groq/Sarvam or kept (DPDP duties apply: callers are in India), directory/log file formats, deploy/infra, major upgrades. Include a **Rollback plan** |

When unsure, call it `one-way`.

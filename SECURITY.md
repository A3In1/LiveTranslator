# Security and privacy

Audit of the whole server (both pipelines, simulators and scripts) on 2026-12-13, at main after
pull requests 1 to 3 were merged. What was found, what was fixed, and what is left to decide.

## Fixed

### Critical

- **One WebSocket message could stop the server.** Sending the text `null` (or a number, or an
  array) to `/ws` or `/media` threw inside the socket handler, before any token check, and Node
  exited. Anyone who found the ngrok address could end every call in progress. Messages are now
  parsed safely (anything that isn't a JSON object is ignored), every handler runs inside a
  try/catch, and a `setup`/`start` with broken fields is refused. Test: `security.test.js`.

### High

- **No limit on message size.** The `ws` library accepts messages up to 100 MB by default. Messages
  are now capped at 64 KB (Twilio's are under 1 KB), and a single audio frame over 1 s is dropped.
- **No limit on calls.** Every call to the Twilio number costs money and, in bridge mode, places a
  second, often international, call to `B_NUMBER`. Calls are now capped: 5 at once
  (`MAX_ACTIVE_CALLS`), 30 an hour in total (`CALLS_PER_HOUR`) and 10 an hour per caller
  (`CALLS_PER_NUMBER_PER_HOUR`). A caller past a limit hears "please try again later" and nothing is
  dialed. `ALLOWED_CALLERS` limits who can call in at all.
- **Idle and unlimited sockets.** A stranger could open WebSockets and leave them open. A socket
  that hasn't sent a valid `setup`/`start` within 10 s is now closed (`WS_SETUP_TIMEOUT_MS`), and no
  more than 50 are open at once (`MAX_SOCKETS`).
- **Remembered languages were stored by plain phone number.** `data/directory.json` now holds each
  number only as an HMAC-SHA256 hash keyed with `DIRECTORY_KEY` (else the Twilio auth token), so the
  file can't be read back into phone numbers without the key. The file is readable by this user only
  (mode 600), is written atomically, and entries unused for `DIRECTORY_DAYS` (180) are dropped. An
  older file keyed by plain numbers is converted the first time it is read.

### Medium

- **Transcripts in the console.** Every final transcript (addresses, flat numbers, OTPs) and every
  summary was printed. They are now left out unless `LOG_TRANSCRIPTS=on`; the log shows the length.
- **Phone numbers in error logs.** Twilio's error messages can name the number; dial and SMS errors
  are now masked (`+91••••••••01`) in the console and in `logs/summaries.jsonl`, which is also mode 600.
- **WebSocket handshakes weren't checked for Twilio's signature.** A handshake with a wrong
  `X-Twilio-Signature` is now refused (403). One without a signature still gets in on its one-time
  token, because Twilio's docs don't say whether Media Streams handshakes are signed; once a real call
  works, set `WS_SIGNATURE=require` to refuse unsigned ones too.
- **Both pipelines' WebSockets were open.** With `PIPELINE=stream`, `/ws` was also listening (and its
  system lines were translated a second time at start-up). Only the active pipeline is built now.
- **`/b-status` acted on any call SID.** It now only acts for the B leg this server dialed for that A.
- **A socket could send a second `setup`/`start`.** Only the first one counts now.
- **One-time tokens could pile up.** At most 2000 are kept; expired ones are dropped first.

### Low

- `X-Powered-By` header removed; form bodies capped at 20 KB.
- `.gitignore` also covers `.env.*` (but not `.env.example`), `*.pem` and `*.key`.

## Checked and fine

- Twilio webhook signatures on `/voice` and `/b-status`; `server.js` refuses to start without
  `TWILIO_AUTH_TOKEN`, so validation can't be off on a real call by mistake.
- No keys, tokens or `.env` in the git history. Keys are only read from the environment and never logged.
- `npm audit`: 0 vulnerabilities (express 5.3, groq-sdk 1.6, twilio 6.4, ws 8.23.1).

## Left for you to decide or set up

- **`DIRECTORY_KEY`.** Set your own (`openssl rand -hex 32`) so rotating the Twilio auth token doesn't
  make the server forget every number's language.
- **`WS_SIGNATURE=require`** after the first phone test, if the handshakes turn out to be signed.
- **`ALLOWED_CALLERS`** for a demo. Caller ID can be faked, so it stops casual callers and cost, not
  a determined attacker.
- **The keypad menu (`IVR=on`)** lets the caller choose who is dialed. Only numbers starting with
  `IVR_DIAL_PREFIXES` (default `+91`) are called, never the caller's own number or the Twilio number,
  and the call caps still apply. Widen the prefixes only with `ALLOWED_CALLERS` set, since each
  typed number is a call you pay for. The menu steps (`/ivr/lang`, `/ivr/number`) need Twilio's
  signature and only work for a call that came in through `/voice`.
- **SMS summaries (`SMS_SUMMARY`, off by default)** text the caller ID, which can be faked: someone
  could make the server text other numbers, a known way to run up SMS bills. Keep it off, or use it
  with `ALLOWED_CALLERS`.
- **`logs/summaries.jsonl`** keeps every summary (with codes and addresses) with no time limit. Delete
  it when you don't need it, or set `SUMMARY_LOG=` to keep none.
- **Third parties.** Audio goes to Sarvam and text to Groq; the AI notice tells callers an AI
  translates the call. Check what disclosure applies where your callers are.
- `ws` 8.23.2 is out (8.23.1 installed); `npm update ws` picks it up.

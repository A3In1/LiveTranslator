# Live Translator (MVP)

Person A calls a Twilio number, and the server dials person B. Each person speaks their own language and hears the other person in it.
Twilio ConversationRelay turns speech into text and text into speech. Groq does the translation.

```
A's phone ⇄ Twilio (STT/TTS, hi-IN) ⇄ server.js ⇄ Groq ⇄ server.js ⇄ Twilio (STT/TTS, en-US) ⇄ B's phone
```

## What you need to do

1. **Twilio account.** Sign up and upgrade to a paid account. A trial account can only call verified numbers and plays a trial message on every call.
2. **Buy a Twilio phone number** with Voice capability.
3. **Turn on ConversationRelay.** In the Twilio Console, accept the *Predictive and Generative AI/ML Features Addendum* (Voice → Settings → General).
4. **Calling India?** To dial +91 numbers, enable India in Voice → Settings → Geo Permissions.
5. **Groq API key** from console.groq.com.
6. **ngrok** (`brew install ngrok`, then `ngrok config add-authtoken <token>`).
7. **Fill in `.env`**: `cp .env.example .env`, then add your values.

## Run

```bash
npm install
ngrok http 3000              # copy the host, e.g. abcd-1234.ngrok-free.app, into PUBLIC_HOST in .env
npm start
```

In the Twilio Console, open your number → Voice Configuration → "A call comes in" → Webhook → `https://<PUBLIC_HOST>/voice` (HTTP POST).

Call the Twilio number from phone A. Phone B (`B_NUMBER`) rings. Start talking once you both hear "you can speak now".

The ngrok host changes every time ngrok restarts. When it does, update `PUBLIC_HOST` and the Twilio webhook.

## Test without phones

```bash
npm test
```

This bridges two fake calls with a stubbed translator. It does not need any keys.

## What to check (feasibility)

- The server log prints `[latency] first token in N ms` for each turn. The goal is under about 1.5 s from when someone stops talking to when the other person hears audio.
- Try both people talking at the same time, fast speech, strong accents, Hinglish, and a regional language (set `LANG_A=ta-IN`, `bn-IN`, and so on).

## Behaviour

- **Interruptions:** each person has their own call, so both can talk at once. If you talk while a translation is playing to you, it stops.
- **Tone:** the prompt tells the model to keep politeness (aap/tu), emotion and intent, and it gets the last 6 lines of the conversation as context.
- **Hang-up:** when one person hangs up, the other call ends. If B doesn't answer, A is told and the call ends.

## Not built yet

Language-picker menu, more than two people, voice cloning, recordings, a database, a UI.
The `/ws` endpoint does not check Twilio's signature. Add that check before sharing the URL publicly.

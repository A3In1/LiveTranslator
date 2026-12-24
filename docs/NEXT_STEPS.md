# What can be built after the MVP

Ranked by how much each one moves the project forward once the phone test has been run. The first group matters for any real use; the rest depend on what the test shows.

## 1. Worth doing right after the phone test

1. **Tune from the test results.** Compare speech providers and models per language (`STT_PROVIDER`, `SPEECH_MODEL`), try `openai/gpt-oss-20b` for speed, and add recognition hints for names and common words. Cheapest way to improve quality and delay. Small.
2. **Language-picker menu.** Done behind `IVR=on`: A presses a key for their language and types B's number (see the README). Still open: asking A for B's language when B's number is new, reading the number back before dialing, and a menu in echo and single modes. Small.
3. **Deploy to a fixed host.** Run on a small cloud server or container (Render, Fly.io, Railway or a VM) so the webhook address stops changing with ngrok. Small.
4. **Consent and call notice.** Done: both people hear a short AI notice in their own language at the start (`AI_NOTICE`, `AI_NOTICE_TEXT_<lang>`). Still open: a spoken consent step (press 1 to continue) if a region requires one. Small.
5. **Cost tracking.** Log minutes per leg and LLM tokens per call and show the cost per call. Needed to price it. Small.

## 2. Quality and product

6. **Better Hinglish and code-mixing.** A Hinglish-aware prompt, keeping English words people actually say in Hindi, and choosing how to speak them to B. Medium.
7. **Voice choice per person**, such as a male or female voice matching the speaker, or a calmer voice. Small.
8. **Glossary per user**: names, places and company terms the translator must keep exactly. Small to medium.
9. **Call summary after hang-up**, sent by SMS or email to both people in their own language. Medium.
10. **Web dashboard**: live calls, transcripts on both sides, delay per turn and costs. Medium.
11. **Recording and transcripts** stored with consent, for quality review. Medium, and it brings data-protection duties.

## 3. Bigger changes, only if the test shows they are needed

12. **Raw Media Streams path**: handle the audio yourself with your own speech recognition (for example a stronger Indian-language model) and voice. Use this if ConversationRelay's recognition or delay is not good enough for a language. Large.
13. **Speech-to-speech translation models** that keep the speaker's voice and emotion. Large, and costly per minute.
14. **More than two people** (a translated conference call). Large.
15. **App or WhatsApp calling** instead of phone numbers, which is cheaper per minute and gives better audio. Large.

## Smaller engineering items

- Restart-safe call state (Redis) if the server ever runs on more than one machine.
- Rate limits and per-number allow lists so a public number cannot be abused.
- Alerts when Groq or Twilio errors pass a threshold.

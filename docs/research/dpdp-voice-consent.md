# DPDP privacy review: caller notice, consent step and a privacy/grievance page

Ticket #54 · GitHub issue #10 · researched 13–14 Dec 2026 · **research only, not legal advice.**

Callers are in India. Their voice and what they say go to Twilio, then to Sarvam (stream pipeline) and Groq.
This note covers what the DPDP Act 2023, the DPDP Rules 2025 and the telecom rules ask of a voice-only service like this one,
what the code does today, and what to build. Legal facts (who the Data Fiduciary is, contact details, retention periods) must come
from the owner, ideally checked by a lawyer. They are marked `[[LIKE THIS]]`.

## Short answer

| Question | Answer |
|---|---|
| Must the spoken AI notice become a press-1 consent? | **Yes, recommended**, for both A and B. DPDP consent must be given by "a clear affirmative action" (Act s.6(1)). Staying on the line after a notice is weak proof of that. A keypress is a clear action and leaves a record. B never chose to use the service, so B needs it most. |
| Is a short spoken notice enough? | It can be **spoken in short form** if it links to a full notice. Rule 3 asks for a notice that stands on its own, in clear and plain language, listing the personal data and each purpose, with the "communication link" to a website or app for withdrawal, rights and complaints. A phone call can't hold all that, so the call speaks the short form and points to a page. |
| Is a grievance contact needed? | **Yes.** Rule 9: publish the contact of the person who answers data questions "prominently" on the website or app. Rule 14(3): answer grievances in at most 90 days. Today (before May 2027) the SPDI Rules 2011, rule 5(9), already ask a body corporate for a named grievance officer who resolves complaints within one month. |
| Is a consent record needed? | **Yes.** Act s.6(10): if consent is disputed, the Data Fiduciary must prove the notice was given and consent was given. Without a record, it can't. |
| When does this become enforceable? | The Act's notice, consent and rights duties and Rules 3, 5–16 apply from **13 May 2027** (18 months after the Rules were published on 13 Nov 2025). Until then, IT Act s.43A + SPDI Rules 2011 apply to a body corporate. Building it now is cheap; retrofitting after real users is not. |
| Does any of this apply to a personal demo? | Possibly not. The Act does not apply to data processed by an individual "for any personal or domestic purpose" (s.3(c)(i)). If the owner only ever calls family and friends, that may cover it. **Owner fact:** who will use it. |

## What the code does today

Checked at `main` (7b944d3: keypad menu #12 and the ws bump #14 merged) plus the open PRs #13 (CI), #15 (phone test) and #16 (cost log, which stores no phone numbers).

| Item | Today | Gap |
|---|---|---|
| AI notice | `AI_NOTICE` on by default. Both people hear "This call is translated by AI." in their language (`src/phrases.js`). It plays while the speech pipeline is already connected. | It names no data, purpose, recipient, retention, rights or contact. There is no consent step, and audio may already be flowing to the speech engine while it plays. |
| When audio leaves | `relay`: ConversationRelay transcribes from `<Connect>` (Twilio and its speech provider). `stream`: audio goes to Sarvam from the first media frame. | A consent step has to come **before** `<Connect>` (a Twilio `<Gather>`), so nothing is transcribed before "yes". |
| B leg | The server dials B. B hears the notice and is then in the call. | B never agreed to anything. |
| Phone numbers | `data/directory.json` stores a keyed HMAC of each number with its language, kept 180 days (`DIRECTORY_DAYS`). | This "remember your language" purpose isn't needed for translation. It needs its own line in the notice, or its own yes. |
| Summaries | `SUMMARY=on`: both people get a summary (SMS off by default), saved to `logs/summaries.jsonl`. A pending change (retention work, not yet in a PR) erases lines after 30 days. | Another separate purpose. It holds addresses and OTPs. |
| Transcripts | Not logged unless `LOG_TRANSCRIPTS=on`. | Fine. |
| Recording | No Twilio call recording is turned on. | Fine. Keep it off, and say so in the notice. |
| Consent record | None. | Needs one (see below). |
| Rights / erasure | No way for a caller to ask to be forgotten; only deleting files by hand. | Needs a simple path. |
| Contact / page | None. No website exists. | Needs a privacy notice page + grievance contact. |

## The rules that apply, point by point

### 1. Notice (Act s.5, Rule 3)

Rule 3 (in force 13 May 2027) says the notice must:
- be "understandable independently of any other information" the Data Fiduciary gives;
- give "in clear and plain language" a fair account, at least "an itemised description of such personal data" and the specified purpose of each, plus the goods or services the processing enables;
- give "the particular communication link for accessing the website or app, or both" and describe other ways to **withdraw consent** (as easily as it was given), **use the rights** under the Act, and **complain to the Data Protection Board**.

Act s.5(3): the person may ask for the notice in English or any Eighth Schedule language. The server already speaks each caller's language, so the spoken notice should play in it (Hindi, Kannada, English today), and the page should have at least those languages.

**What that means here.** The data, itemised:

| Personal data | Purpose | Goes to | Kept |
|---|---|---|---|
| Your voice during the call | Turn speech into text and text into speech | Twilio (USA) [and its speech provider] · Sarvam (India) | Not stored by this service. Providers: see section 5 |
| What you say, as text | Translate it into the other person's language | Groq (USA) | Not stored by this service unless `[[LOG_TRANSCRIPTS]]` |
| Your phone number | Place and connect the call; limit abuse | Twilio | Twilio's call records: `[[TWILIO RETENTION]]` |
| Your phone number (hashed) + your language | Remember your language for the next call *(optional)* | This server | `[[DIRECTORY_DAYS]]` (180 today) |
| A summary of the call | Send you the key points afterwards *(optional)* | Groq; this server | `[[SUMMARY_LOG_DAYS]]` (30 in the pending change) |
| Consent record | Prove what you agreed to | This server | `[[CONSENT_LOG_DAYS]]` |

### 2. Consent (Act s.6, s.7)

- s.6(1): consent must be "free, specific, informed, unconditional and unambiguous with a clear affirmative action", and limited to the personal data needed for the purpose.
- s.6(4): withdrawing must be as easy as giving it. s.6(6): after withdrawal, stop processing within a reasonable time.
- s.6(10): the Data Fiduciary must be able to prove that notice and consent were given.
- s.7(a), "voluntarily provided": a lawful basis without consent when the person gives their data for a specified purpose and hasn't said no. Commentators disagree on how far it reaches. The safer reading is that the person must have **started** the sharing themselves (LiveLaw, Bar & Bench). That might cover A, who called in, but it does not cover B, who was dialled.

**Recommendation: a press-1 step for both legs, before any audio leaves.**

```
A calls → <Gather numDigits=1 timeout=8> short notice … "Press 1 to agree and start. To stop, hang up." </Gather>
   1      → consent record (agreed) → (IVR menu, if on) → dial B → <Connect>
   other / nothing after 2 tries → consent record (declined / no input) → "Goodbye" → hang up. Nothing is sent to Sarvam or Groq.
B answers → same <Gather> in B's language, opening "<A's language> speaker wants to talk to you through an AI translator."
   1      → consent record → <Connect>
   other  → consent record → B hears goodbye; A hears "The other person did not agree"; both hang up.
```

Notes for the build:
- It works with both pipelines, because the step runs in TwiML before `<Connect>`. It also fits the keypad menu from PR #12, which already uses `<Gather>`.
- **Consent first, then anything else** that touches their data. A's language choice in the IVR is fine either way, since it's a keypress, not their voice.
- The extra purposes (remembering the language, the summary) should not ride on the translation "yes" (s.6(1) "specific"; "limited to necessary data"). There are two simple options, and the owner chooses: **(a)** keep them **off** for India callers until there's a separate opt-in (for example "press 2 to also get a summary"); **(b)** one notice that names them, and a "press 1 / press 2 for translation only" choice. (a) is the smallest change.
- Hanging up stops everything at once, which makes withdrawal as easy as consent during a call. After the call, withdrawal means erasing the stored language and summaries (see the "forget me" ticket).
- Children (Act s.9, Rule 10): verifiable parental consent can't be done on a phone call. The notice should say the service is for adults (18+). `[[MIN AGE / CHILDREN POLICY]]`.
- Time cost: about 12–20 s of extra talk per leg. Keep the spoken text short, let the caller press 1 while it's still playing (barge-in is built into `<Gather>`), and play the full version only if they press 2 ("press 2 to hear more").

**Draft short spoken notice** (English; the owner approves it, then it is translated into Hindi and Kannada by hand, not by the LLM at call time):

> "This call is translated live by AI. Your voice and words go to Sarvam in India and to Twilio and Groq in the USA, only to translate this call. Nothing is recorded. `[[Your language is remembered for next time.]]` Privacy details and how to complain: `[[SHORT URL]]`, or email `[[GRIEVANCE EMAIL]]`. Press 1 to agree and start. To stop, hang up."

Version it (`NOTICE_VERSION=2027-01-v1`, say) and keep each version's text in the repo, so a consent record can be traced to the exact words heard.

### 3. Consent record

What to store, one JSON line per leg (`logs/consent.jsonl`, mode 600, like the other logs):

```json
{"ts":"2026-12-13T10:00:00.000Z","call":"CA…","role":"A","num":"h:3f9a…","lang":"hi-IN","notice":"2027-01-v1","choice":"agreed","digit":"1","pipeline":"stream"}
```

- `num` uses the same keyed HMAC as `data/directory.json`. No plain numbers.
- `choice`: `agreed` | `declined` | `no-input`. A record of "declined" shows that the service then sent nothing.
- How long: long enough to prove consent if it is disputed. `[[CONSENT_LOG_DAYS]]`. A lawyer should set this, with the next point in mind.

### 4. Retention: a possible clash with the 30-day work

- Act s.8(7): erase personal data once the purpose is done or consent is withdrawn, unless a law says to keep it.
- **Rule 6(1)(e)** (security safeguards, from 13 May 2027) asks a Data Fiduciary to "retain such logs and personal data for a period of one year, unless compliance with any law for the time being in force requires otherwise", to detect and investigate unauthorised access. Rule 8(3) has a similar one-year floor for personal data, "traffic data and other logs", but it is tied to the **Seventh Schedule** purposes (State security, legal duties, SDF assessment). Commentators disagree on how widely either applies.
- **CERT-In Directions (28 Apr 2022)**: service providers, intermediaries, data centres, **body corporates** and government bodies keep ICT system logs for a rolling **180 days** within India, and report cyber incidents to CERT-In within **6 hours**.

The pending retention change erases summaries and latency lines after 30 days, which matches s.8(7). Whether access logs (not the summaries themselves) must be kept for a year is a **lawyer question**. The likely answer is to keep **security/access logs** (who called when, with hashed numbers, no content) for a year, and erase **content** (summaries) quickly. Today the server keeps no access log on disk at all, only the console.

### 5. Processors and transfers abroad (Act s.8(1)–(2), s.16, Rule 15)

- The Data Fiduciary stays responsible for what its processors do, and may use a processor only "under a valid contract" (s.8(2)). That means the Twilio, Groq and Sarvam terms / DPAs the owner accepts when signing up. `[[CONFIRM DPAs ACCEPTED]]`.
- Transfers abroad are allowed unless the government restricts a country (s.16). Rule 15 adds conditions only for data made available to a foreign State. The USA (Twilio, Groq) is not restricted today. The notice should still say "USA".
- **Groq**: its docs say inputs and outputs are not used for training, and that any customer can turn on **Zero Data Retention** in Settings → Data Controls. Turn it on. Its pages disagree on what is kept by default.
- **Sarvam**: its pages say API inputs are not used for training and are deleted after processing by default, with a configurable retention per product, and processed and stored in India. Check that the workspace retention is set to zero.
- **Twilio**: keeps call logs (numbers, times) under its own retention. ConversationRelay needs the "Predictive and Generative AI/ML Features Addendum". Leave call recording off.

### 6. Rights, grievance and contact (Act s.11–14, Rules 9, 14)

- Rights: access a summary of the data and processing, correction/erasure, grievance redressal, and nominating someone.
- Rule 14(1): publish "on its website or app" how to make those requests. Rule 14(3): answer grievances within a reasonable time, **at most 90 days**.
- Rule 9: "prominently publish on its website or app, and mention in every response" to a rights request, the business contact of the DPO (only Significant Data Fiduciaries need a DPO) or "a person who is able to answer" questions about the processing.
- SPDI Rules 2011, rule 5(9) (until the DPDP Act replaces s.43A): a grievance officer, name and contact published, complaints resolved within one month.
- The person can complain to the **Data Protection Board** after using the service's own grievance route (s.13(3)).

**A voice-only service has no website or app,** yet Rule 3 and Rules 9 and 14 all point to one. So a small public page is needed. It doesn't need to be part of this server. Where it's hosted is the owner's decision. The project is not live anywhere yet.

Page contents (template; every `[[…]]` from the owner):

1. Who runs it: `[[LEGAL NAME]]`, `[[POSTAL ADDRESS]]`, `[[EMAIL]]` (and CIN if a company).
2. What the service does, in two lines.
3. The data table from section 1, with each purpose and how long it's kept.
4. Who it's shared with: Twilio (USA), Groq (USA), Sarvam (India); not sold, not used for training (per their terms).
5. Your choices: press 1 or hang up; how to stop the language memory and summaries; how to ask for erasure ("forget my number").
6. Your rights: access, correction, erasure, nomination, grievance. How to use them: `[[EMAIL / PHONE]]`. Answer time: `[[≤ 30 days]]` (inside both the SPDI one month and the DPDP 90 days).
7. Grievance contact: `[[NAME]]`, `[[DESIGNATION]]`, `[[EMAIL]]`, `[[PHONE]]`. Then the Data Protection Board of India.
8. Children: the service is for adults.
9. Breach: what happens, and who is told (people affected and the Board under Rule 7, within 72 hours for the Board; CERT-In within 6 hours).
10. Notice version and date, and the languages it's offered in (English, Hindi, Kannada).

### 7. Breach (Act s.8(6), Rule 7)

Tell the people affected without delay, in plain words, and the Board without delay, with a full report within 72 hours of becoming aware (the Board may allow longer on a written request). Cyber incidents go to CERT-In within 6 hours. The only stored personal data is the hashed directory, the summaries and (once built) the consent log, so a breach runbook can be short. It belongs on the page and in SECURITY.md.

### 8. Telecom rules (flag only; for a lawyer)

- **Calling India from Twilio**: Twilio's India guidelines say outbound calls to India can only come from non-Indian numbers. Since Oct 2024 DoT blocks international calls that show an Indian caller ID, and carriers are told to label calls from abroad "International Call". B will see a foreign number marked international. The consent prompt for B should therefore say who is calling and why, in its first seconds, or B will hang up. The same page says "Voice OTP/2FA is not permitted and may be blocked" on calls to India. That is aimed at OTP-delivery services, not a translator that repeats an OTP a caller says, but the lawyer should confirm it.
- **Authorisation**: the Telecommunications Act 2023 s.3(1) needs an authorisation to *provide telecommunication services*. DoT notified the new authorisation rules on 23 Jun 2026. Whether a service that receives a call and bridges it to a second number through a licensed carrier (Twilio) needs its own authorisation, once it's offered to the public, is a **lawyer question**. It is very unlikely to matter for a private demo.
- **Unsolicited calls (TRAI TCCCPR 2018)**: the B call is placed because A asked for it, and isn't promotional. It doesn't look like commercial communication, as long as the service never dials marketing or promotional calls.
- **AI-generated voice**: the IT (Amendment) Rules 2026 labelling duties are aimed at intermediaries that host synthetic media. This service isn't one, but the spoken notice ("translated live by AI") already covers the honest-disclosure point.
- **Voice as biometric data**: the SPDI Rules 2011 list biometric information, which includes "voice patterns", as sensitive personal data, and ask for written consent (letter, fax or email) before collecting it. Ordinary speech sent for transcription is arguably not "voice patterns" used to identify someone. Ask the lawyer, since this applies **before** May 2027.

## Facts needed from the owner

1. **Who is the Data Fiduciary?** `[[LEGAL NAME]]`: you as an individual, a sole proprietorship, or a company (with `[[CIN]]`). It decides whether the SPDI Rules and CERT-In directions apply today.
2. **Who will call?** Only you, family and friends (the personal/domestic exemption may apply), or the public.
3. **Grievance contact**: `[[NAME]]`, `[[DESIGNATION]]`, `[[EMAIL]]`, `[[PHONE]]`, `[[POSTAL ADDRESS]]`, and the answer time you'll commit to.
4. **Where the privacy page lives**: `[[PRIVACY URL]]`, plus a short form that's easy to say aloud.
5. **Optional features for Indian callers**: keep remembering the language and saving summaries (with a separate yes), or turn them off.
6. **Retention**: `[[SUMMARY_LOG_DAYS]]`, `[[DIRECTORY_DAYS]]`, `[[CONSENT_LOG_DAYS]]`, and whether to keep a one-year access log (Rule 6(1)(e)).
7. **Processor setup done?** Groq Zero Data Retention on, Sarvam retention at zero, Twilio recording off, DPAs accepted.
8. **Lawyer**: who checks the notice text, the s.7(a) question, the SPDI "voice patterns" question and the telecom authorisation question.

## Proposed follow-up tickets

1. **Notice text v1 (docs, S)**: `docs/PRIVACY_NOTICE.md` holds the short spoken notice and the full page text, versioned, in English, Hindi and Kannada, with `[[PLACEHOLDERS]]` and one `ask_human` for the facts above. It blocks 2 and 5.
2. **Press-1 consent for A and B (feature, M)**: a `CONSENT=on` flag, with a `<Gather>` before `<Connect>` on both legs, for both pipelines. Declined or no input ends the call politely, and nothing reaches Sarvam or Groq. A is told if B declines. Tested offline.
3. **Consent record (feature, S)**: `logs/consent.jsonl` with hashed numbers, notice version, choice and a retention setting.
4. **"Forget my number" (feature, S)**: `npm run forget -- +91…` erases that number's directory entry (and its summaries, once they carry the hash), and a keypad option on the consent prompt turns off the language memory.
5. **Privacy and grievance page (feature, S)**: a static, translatable HTML page built from ticket 1's text, in the repo. Hosting is the owner's choice.

Processor setup (Groq ZDR, Sarvam retention) is a checklist for the owner's dashboards, not code, so it goes in ticket 1's doc.

## Sources

- DPDP Rules 2025, PIB backgrounder (notified 14 Nov 2025; phased over 18 months): https://pib.gov.in/PressReleasePage.aspx?PRID=2190655
- DPDP Rules 2025, text quoted from the Gazette G.S.R. 846(E): Rule 3 https://dpdprules.org/rules/3 · Rule 6 https://dpdprules.org/rules/6 · Rule 7 https://dpdprules.org/rules/7 · Rule 8 https://dpdprules.org/rules/8 · Rule 9 https://dpdprules.org/rules/9 · Rule 10 https://dpdprules.org/rules/10 · Rule 14 https://dpdprules.org/rules/14 · Rule 15 https://dpdprules.org/rules/15 · Seventh Schedule https://dpdprules.org/rules/seventh-schedule (third-party copy; check against the Gazette PDF before relying on exact words)
- Commencement (Rules 3, 5–16 from 13 May 2027): Delhi IT dept annexure https://it.delhi.gov.in/sites/default/files/IT/generic_multiple_files/annexure-i.pdf · Taxmann https://www.taxmann.com/post/blog/analysis-indias-dpdp-act-and-rules/
- DPDP Act 2023 (s.3, 5, 6, 7, 8, 9, 11–16): https://www.dpdpa.com/dpdpa2023/chapter-2/section7.html and the India Code text
- Rule 8(3) scope debate: SFLC.in https://sflc.in/sflc-ins-initial-comments-on-the-digital-personal-data-protection-rules-2025/ · Bar & Bench https://www.barandbench.com/view-point/meity-notifies-final-digital-personal-data-protection-rules-2025 · Mondaq https://www.mondaq.com/india/privacy-protection/1707558/digital-personal-data-protection-rules-2025-highlights
- s.7(a) "voluntarily provided": LiveLaw https://www.livelaw.in/articles/interpreting-voluntarily-provided-section7a-dpdp-act-524783 · call-centre data https://www.livelaw.in/articles/dpdpa-says-about-call-centre-data-548760 · Bar & Bench https://www.barandbench.com/law-firms/view-point/voluntary-provision-of-data-under-the-dpdp-act
- CERT-In Directions 2022 (180-day logs, 6-hour reporting): Khaitan & Co https://khaitanco.com/sites/default/files/2022-04/Ergo_30042022.pdf · Internet Society brief https://www.internetsociety.org/resources/doc/2022/internet-impact-brief-india-cert-in-cybersecurity-directions-2022/
- Groq data controls / ZDR: https://console.groq.com/docs/your-data
- Sarvam data retention: https://docs.sarvam.ai/api/platform/data-retention · privacy policy https://sarvam.ai/privacy-policy
- Twilio India voice guidelines: https://www.twilio.com/en-us/guidelines/in/voice
- DoT spoofed international call blocking: https://sancharsaathi.gov.in/SancharSaathiDocuments/ImportantDocuments/Press%20Release-Government%20issues%20directions%20for%20blocking%20of%20incoming%20international%20spoofed%20calls%20displaying%20Indian%20mobile%20numbers.pdf
- Telecommunications Act 2023: https://indiacode.nic.in/handle/123456789/20101 · authorisation rules 2026 (JSA, June 2026): https://www.jsalaw.com/?p=58393
- Command Deck India checklist (IT Rules 2026, SPDI rule 5(9), complaint timelines), checked 12 Dec 2026.
- Re-checked 14 Dec 2026: Rules 3, 6, 7 and 9 on dpdprules.org and Twilio's India voice guidelines. The PIB page refused automated reads (HTTP 403), so the 13 vs 14 Nov 2025 date comes from the Gazette masthead (13 Nov) and PIB (14 Nov) via dpdprules.org. Either way, the 18-month duties start in mid-May 2027.

Rules change. Check these again before the service is opened to anyone outside the owner's own circle.

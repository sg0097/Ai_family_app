# AI Family Care

For children living away from their parents: stay involved in their daily routine, remind them with love, and know how their day went. Parents reply on WhatsApp; children see the day on a web dashboard.

## What we're building on

Parents forget, not because they don't care, but because no one reminds them. When their own child reminds them, it feels like affection, and they act on it. So this isn't a reminder app. It carries the child's affection through the day, and every design decision should protect that.

**We say:** "For children living away from their parents. Stay involved in their daily routine, remind them with love, and know how their day went."

**We never say:** that it improves a parent's health, that it "monitors", "tracks" or "keeps a check on" a parent, or anything like "AI doctor", "health insights" or "detects problems". Use "stay involved", never "keep a check": a parent who feels watched stops replying.

Rules for the product:

- **Claim only what works reliably.** If it isn't tested with real families, it isn't on the website.
- **The child's affection is real.** Every reminder is signed with the child's name ("— Priya"). The child can write it in their own words (`Routine.message`) or record it in their own voice. The app only delivers it; it never pretends to be the child.
- **Few features, each solid.** One failure breaks the parent's trust.
- **Easy for the parent:** one tap or "haan". Nothing to learn.
- **Support, don't replace.** The app gives the child reasons to call; it doesn't replace calling.

**Version 1 runs without AI.** Reminders, button replies, simple replies like "haan" and readings like 130/80 (rules), Today, alerts and HELP, nudges, voice notes and the doctor report all work without a model. Features that depend on AI (free-text understanding by the model, "Ask about Mummy", noticed patterns) are behind `LABS=on` and stay off until they've been proven in Hinglish with real parents.

## Run it

Needs Node 20+, Postgres 16 and Redis (Docker, or installed directly), and optionally [Ollama](https://ollama.com) with `qwen3:8b` (or set `OLLAMA_MODEL`).

```bash
npm install
npm run db:up                         # with Docker: Postgres :5444, Redis :6391
cp server/.env.example server/.env    # first time only
npm run db:migrate
npm run dev                           # API :4200 + web :5180
```

Without Docker: `brew install postgresql@16 redis && brew services start postgresql@16 && brew services start redis`, create a `familycare` role and database, and point `DATABASE_URL` (port 5432) and `REDIS_URL` (port 6379) in `server/.env` at them.

Open http://localhost:5180 for the landing page, then create an account. In dev (`WHATSAPP_PROVIDER=fake`):

- **✨ Add demo parent** on the family page creates a parent with 45 days of history, so every chart has data.
- **📱 Parent's phone** (bottom-right on a parent's dashboard) is a WhatsApp simulator: reply as the parent, tap buttons, run the scheduler or send a reminder now.

## The child dashboard

The parent page answers one question first: **is she okay today, and do I need to do anything?**

| Tab | What's there |
|---|---|
| Today | Status line ("All good so far", "1 thing needs you" + Call), today's reminders (tap to change, + Add, Remind now), latest readings, this week so far, the parent's last words, Good to know, Ask. A new parent starts with "Set up reminders" |
| Care | Medicines as prescribed (dose, instructions) with tablet counts and refill alerts; doctor visits with WhatsApp reminders the evening before and on the day; shared family notes; the **doctor visit report** (printable) |
| Reminders | Every reminder with time, how often and its follow-up/alert rule; add, change (with a preview of the exact WhatsApp message) or pause; one-tap suggestions |
| Weekly report | One-line summary, what changed, 4 at-a-glance numbers, the reminders grid, BP chart and exact readings, water, feelings, mentions, and what's not known. Browse past weeks, and **Save as PDF** to share or take to the doctor |
| History | Charts, every record (add or remove), and the WhatsApp messages |
| Settings | Profile, timezone, emergency number, **message language** (Hinglish / हिंदी / English), the **care team** (invite siblings), WhatsApp status, removal |

The status wording lives in one place (`web/src/status.ts`) so the family page and the parent page always agree.

**What to do** (`insights/suggest.ts`, Today). Up to four next steps for the child, each with one button, from fixed rules over what the parent said this week: call when they said "not good" or went quiet; tell the doctor about a pain mentioned on 2+ days (or ask about it if no visit is booked); order tablets running out; ask for a reading not sent in a while (Remind now); try another time for a reminder that keeps getting no reply; add your voice to a medicine often answered "not yet"; take the report to a visit in the next 3 days; listen to new voice notes; call when your voice note has waited 12 hours without being heard; a birthday coming up; a midday water reminder when water is below the family's own goal. Things the family can do, never medical advice and never a judgement of a reading. Hidden suggestions are remembered in the browser.

**Weekly report** (`insights/report.ts`). Built only from the records, with no AI, so nothing is invented. Readings are listed, never judged. Mid-week it compares with the *same days* of last week, so a Wednesday never reads as "fewer than last week". Every Sunday from 7 PM (parent's time), the child gets "Mummy's weekly report is ready" (bell + WhatsApp).

**Schedules.** Each routine runs every day, on chosen weekdays (e.g. a Sunday sugar test), every N days, or monthly (`routines/schedule.ts`). Weekly and monthly checks are only expected, flagged or asked about on their days.

**Care rules** (`care/rules.ts`, every minute, no AI). If a reminder is unanswered or answered "not yet":
1. **Follow-up:** one gentle second reminder to the parent after the routine's follow-up delay, never between 10 PM and 7 AM.
2. **Alert to the child:** if it's still not done after the alert delay that day. Shown under 🔔, and sent to WhatsApp if the child set a number.
3. **"Sorted" update:** if the parent confirms after the child was alerted.
4. **Silence:** if reminders went out but nothing came back for 24 hours, one "haven't heard from them" alert.

Defaults by type: medicine nudges after 1h and alerts after 3h; BP and sugar after 2h and 5h; walk and feeling only get a nudge; water does neither. Every routine can change these.

**Ask about Mummy** (`insights/ask.ts`) builds facts from the database first, and the model only phrases them. A deterministic check (`insights/grounding.ts`) rejects any answer with a number or date not found in the facts, or with judgement words ("normal", "dangerous"…). When an answer is rejected, the records are shown instead. Small local models do get facts wrong, so for production use a stronger hosted model behind the same gateway.

```bash
npm test          # parser, schedule, grounding, red-flag and symptom tests
npm run typecheck
```

## How it works

```
web (React) ──► API (Fastify) ──► PostgreSQL
                    │
WhatsApp webhook ───┤──► inbound queue ──► conversation processor ──► outbound queue ──► WhatsApp
                    │                        rules first → Ollama only if unsure
scheduler (every minute, BullMQ) ──► reminders ─────────────────────────┘
```

"Don't use AI where normal software is better":

| Job | Done by |
|---|---|
| Reminders, missed-day closing | `routines/scheduler.ts`, no AI |
| "haan", "138/85", "5 glass", button taps | `conversation/rules.ts` (regex + word lists) |
| Symptoms, mixed or ambiguous messages | `conversation/llm.ts` (Ollama, JSON schema, then validated) |
| Today view, weekly summary | `insights/index.ts` (queries + arithmetic) |
| Emergency | Only an explicit `HELP` message or button. Never inferred. |

Key ideas in the data model (`server/prisma/schema.prisma`):

- **`RoutineOccurrence`** is one routine on one day: the question waiting for an answer. A reply like "haan" is matched to it. If several questions are open, the parent is asked which one they mean.
- **No reply is not a miss.** Unanswered occurrences close as `NO_RESPONSE`, separate from `NOT_DONE` (parent said no). The dashboard says "No reply" / "not updated for 4 days", never "missed".
- **Consent first.** Adding a parent sends one invite. Nothing else is sent until they reply yes, and `STOP` pauses everything.
- **24h window.** `whatsapp/outbound.ts` sends a free-form message if the parent wrote in the last 24h, otherwise a pre-approved template (`conversation/copy.ts` names them).
- **Implausible values are rejected** (e.g. BP 85/138). All plausible values are stored as reported, without interpretation.

## Family and accounts

- **Care team:** whoever adds a parent is the owner and can invite siblings by email. An invite only works for the email it was sent to, so a forwarded link can't give a stranger access. Everyone on the team sees the same dashboard and gets the same alerts. Members can leave; only the owner can remove the parent or people.
- **Languages:** every WhatsApp message (reminders, follow-ups, replies, appointment reminders) is written in Hinglish, Hindi (Devanagari) or English (`conversation/copy.ts`). The reply rules understand Hindi-script answers such as "हाँ", "ले ली", "नहीं" and Devanagari digits. In-app previews are built by the same server code, so they always match.
- **Password reset:** the emailed link works once, for an hour, and only its hash is stored. Resetting signs out every older session.

## Brand: clean and calm

The look is deliberate, so new screens should follow it (tokens at the top of `web/src/styles.css`, with later layers at the end: "Clean & compact" and "Calm accents"):

- **White and quiet:** white page, hairline borders instead of shadows, small type (14px in the app) and tight spacing so a parent's day fits on one screen. Today is a dashboard grid: reminders on the left, visits, readings and the week on the right.
- **Colour:** soft ink for text and links, a lime accent only for the main action, sage (`--ok`) only for small marks like progress and "done", and pastel tiles (sage, sky, sand, lilac). No bold green text.
- **Type:** *Plus Jakarta Sans* (variable) for everything, *Mukta* for Devanagari, and *Kalam* (handwriting) **only for the parent's own words**.
- **Motion:** cards reveal on scroll, numbers count up, rings fill, bars grow and charts draw (`web/src/motion.ts`). All of it is turned off for `prefers-reduced-motion` and in print.
- Every text pair passes WCAG AA in light and dark mode.

## Voice, check-ins, memory and plans

- **Voice notes:** the child records up to a minute in the browser: in Care → Your voice, or right inside a reminder ("Record it in your voice", also while adding one). A clip plays with a reminder, just before the text. Clips are stored in Postgres (≤ 1 MB each, 20 in the library per parent); move them to object storage if that grows. Chrome's WebM is converted to OGG/Opus (ffmpeg, `lib/audio.ts`) before it goes to WhatsApp. Voice is Premium (and the trial); after a downgrade reminders carry on in words only.
- **The voice is never dropped** (`whatsapp/voice.ts`). WhatsApp only carries audio within 24 hours of the parent's last message, and no template can hold audio. Outside that window the parent gets the words plus one button, "▶️ Suniye" (template `child_voice`), and the voice waits (`VoiceWaiting`). Tapping it, or writing anything, opens the window: the voice goes, followed by the reminder's question with its ✅/❌ buttons if it's still unanswered. Typing "suno" works too. A reminder's voice isn't pushed after that reminder is already answered (it waits for the tap instead), nothing follows HELP or a serious mention, and anything unheard after 7 days, or after STOP, is given up. The child sees each voice as *Waiting for Mummy to tap ▶*, *Sent*, *Delivered*, *Seen* (WhatsApp's read receipt) or *Didn't reach Mummy*, and "What to do" suggests a call once one has waited 12 hours.
- **The parent's voice notes:** when the parent answers on WhatsApp by speaking, the worker downloads the audio, keeps an MP3 copy (plays in every browser, length read from its size) and shows it on Today under "Voices" (`ParentVoiceNote`). Nothing transcribes or interprets it: v1 has no AI, so the family listens. The child gets a 🎤 notification. If a medicine or walk reminder is open, the parent's reply also offers the usual ✅/❌ buttons, so the day still adds up. Hearing the parent is free on every plan.
- **Keeping their voice:** History → Voices lists every voice note both ways, by day. Each of the parent's can be saved to the device ("Mummy 12 Dec 2026, 8.14 PM.mp3").
- **Your voice, any time:** Today → Voices ("Reply in your voice" / "Send your voice") and Say hi → "Say it in your voice" record and send straight to the parent (Premium, like all child voice). Inside the 24h window it goes at once; outside it, it waits for the ▶️ tap as above. These are `VoiceClip` rows with `kind = 'reply'` or `'hello'`, outside the 20-clip library.
- **Special days** (Care → Special days, `care/specialDays.ts`): birthdays, anniversaries or any yearly date. The child is notified from 6 PM the evening before and on the day; an optional wish goes to the parent at 8 AM on the day, signed with the child's name, once a year (`lastSentYear`), and it can carry the child's voice (`kind = 'wish'`, deleted with the day or when replaced). 29 February is kept on the 28th in other years. Outside the 24h window the wish needs the `child_wish` template, or `child_voice` when it has a voice.
- **Simulator:** the 🎤 button in "Parent's phone" records a voice note as the parent (`/dev/inbound-voice`). "Close 24h window" pretends the parent last wrote a day ago, to try the ▶️ Suniye path without waiting.
- **Check-ins:** "Check in" on Today sends a short note from the child, with three one-tap answers (good, okay, not so good). The answer is stored as how they felt, and the family is told. At most 5 a day.
- **Memory:** a deterministic worker (`care/memory.ts`, no AI) looks for patterns over 30 days: a symptom on 3 or more days, not feeling good on 3 or more days, the same words with a routine ("after breakfast"), and replies that usually come well after the reminder time. Each pattern carries its evidence. The family keeps or dismisses it, and dismissed ones never come back. Kept ones are given to Ask as facts.
- **Plans:** 7-day free trial with everything open (reminders stop when it ends unless the account pays). **Basic ₹100 per parent a month:** reminders in your words signed by you, one-tap replies, Today, the evening "4 of 5 done" note, HELP, medicines and refills, doctor visit reminders, this week's report, 2 weeks of history. **Premium ₹149 per parent a month:** adds reminders in your own voice, "Say hi", brothers and sisters sharing, the doctor visit report and full history. Premium features follow the plan of whoever added the parent. With Razorpay keys set, the plan page opens Razorpay Checkout (UPI, cards); without them, demo/dev simulates choosing a plan and live says payments are coming.
- **1 PM summary:** for people who turn it on (Family dashboard → alerts), a WhatsApp note at 1 PM parent time with what's done so far and what's still waiting.

## What the assistant understands (no AI)

`conversation/asks.ts` reads what the parent writes in Hinglish, Hindi or English and does the work, so the child only has to tap:

- **Handles it itself:** readings, done / not yet, "baad mein le lungi" (asks again later that day, `snoozedUntil`), "aaj kaunsi dawa leni hai?" (today's list), "doctor kab hai?" (next visit), greetings (said back, "Radhe Radhe 🙏" mirrored).
- **Turns asks into one-tap to-dos** (`Need`, shown on Today → What to do, most pressing first): medicine ran out or running low, things to buy, fix or pay, a doctor's visit with its day and time, "call karna", "kab aaoge", missing you, help (urgent: everyone is told at once). Asking again counts up instead of adding a duplicate.
- **Tells the parent when it's sorted:** "Done · tell Mummy" sends "Priya ne aapki dawa (Telma 40) ka intezaam kar diya hai ❤️" (template `child_note` outside 24h). "Add the visit" opens the appointment prefilled with what she said.
- **Never "samajh nahi aaya":** anything it doesn't recognise is passed on to the child ("Priya ko bhej diya ❤️"). Under each of the parent's messages the child sees what was done with it ("On your list: Order more Telma 40", "BP 138/85 saved").

## Safety and privacy rules

These are deliberate; keep them when changing the product.

- **Never diagnose or judge.** Readings are shown exactly as sent. The AI may only phrase facts from the records, and answers that add numbers, dates or judgement words are rejected (`insights/grounding.ts`).
- **Missing is not missed.** No reply is shown as unknown, never as a missed dose.
- **Symptoms reach the child promptly**, in the parent's own words, once per symptom per day. Serious signs (chest pain, breathing trouble, fainting, a fall, face/speech/numbness, bleeding) are matched by a fixed list in English, Hinglish and Devanagari (`care/redflags.ts`, no AI). They always go to the child's WhatsApp, appear at the top of Today, and the parent is reminded that HELP and the emergency number exist. Nothing declares an emergency on the parent's behalf.
- **Times are the parent's time** everywhere on a parent's pages. Alerts say "(Times are Mummy's time.)" when the child is in another timezone.
- **Consent first; STOP always works.** Queued reminders are dropped once a parent says STOP or is removed.
- **Deletion is real.** Removing a parent (type their name) or deleting the account (password) deletes all their records.
- **Limits.** Sign-in is rate-limited (10 per 15 min) and so is Ask (30 per hour). Logs never contain message text, AI answers or full phone numbers.
- **Production refuses unsafe config:** a weak `JWT_SECRET`, the fake WhatsApp provider, or a missing `META_APP_SECRET` (set `NODE_ENV=production`). The simulator and demo routes are never enabled in production.

## Deploying (Render)

`render.yaml` sets up everything: one web service (API + reminder workers + website), Postgres and Redis, in Singapore.

1. Render dashboard → **New → Blueprint** → pick this repo → **Apply**.
2. Wait for the build to finish (about 5 minutes). The app is at `https://family-care-<random>.onrender.com`.

This first deployment is a **demo** (`APP_MODE=demo`): WhatsApp is simulated, a banner says so, and the phone simulator and demo data are available. There's no AI model online, so Ask shows the records instead of a summary. On the free plan the service sleeps when idle (reminders pause until someone opens the site), and the free database expires after 30 days.

For real parents: set `APP_MODE=live`, `WHATSAPP_PROVIDER=meta` and the `META_*` secrets, and move to paid plans. Production refuses to start with a half-safe setup.

## Going live on WhatsApp

1. Create a WhatsApp Business app in Meta, then set `WHATSAPP_PROVIDER=meta` and the `META_*` vars.
2. Point the webhook to `https://<host>/api/webhooks/whatsapp` (signature-verified with `META_APP_SECRET`).
3. Get these templates approved, in each language you offer (`en` for Hinglish, `hi`, `en_GB`): `consent_request`, `routine_confirm`, `routine_followup`, `reading_request`, `wellbeing_check`, `appointment_reminder`, `child_update`, `child_checkin`, `child_reminder`, `child_wish` (params: child's name, the wish), `child_note` (params: child's name, the words), `child_voice` (params: the words, the child's name; one quick-reply button "▶️ Suniye" / "▶️ सुनिए" / "▶️ Listen" with payload `voice:listen`). Reminder and follow-up templates take the child's first name as their last parameter (the signature). Parameters and buttons are listed in `server/src/conversation/copy.ts`; line breaks in parameters are flattened before sending, since WhatsApp rejects them.

In production, run the API and workers separately with `ROLE=api` / `ROLE=worker`.

## Not built yet

LLM-written summaries. Real WhatsApp and Razorpay are written but have never run against the live services; they need your accounts (see the launch checklist). The Meta voice paths (`sendAudio`, `downloadMedia`, the `child_voice` button) are untested against real Meta. Phone simulator stays until real WhatsApp is connected.


## Launch checklist

Everything below the line "Code" is built and tested; the rest needs your accounts. Secrets go in the host's environment settings (or `server/.env` locally), never in chat or git.

**Code (done)**
- 7-day trial, Basic ₹100 and Premium ₹149 per parent; reminders stop when a plan ends.
- One evening summary to the child; HELP and serious symptoms are the only interruptions.
- Razorpay Checkout (UPI, cards): signed verification plus a webhook backup, one month per payment, idempotent activation.
- WhatsApp: inbound parsing, signature check, delivery receipts, voice notes converted from WebM to OGG/Opus (ffmpeg).
- Admin console at `/app/admin` (users, tiers, delivery failures, queue health, comp a plan, suspend). Needs `ADMIN_EMAILS`.
- Privacy and Terms pages, consent line at signup.

**You (needs your accounts)**
1. **Meta WhatsApp:** business account, a number, and approved templates (in each language you offer: Hinglish/Hindi/English): `consent_request`, `routine_confirm`, `child_reminder`, `routine_followup`, `reading_request`, `wellbeing_check`, `appointment_reminder`, `child_checkin`, `child_wish`, `child_note` ("sorted" messages), `child_voice` (the ▶️ Suniye invite when audio can't go yet), and `child_update` (for the child's evening note). Subscribe the webhook to audio messages too: the parent's voice notes arrive as `type: audio` and are fetched with `downloadMedia` (never yet run against real Meta). Wording lives in `server/src/conversation/copy.ts`. Set `WHATSAPP_PROVIDER=meta`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_APP_SECRET`, `META_VERIFY_TOKEN`; point the webhook at `/api/webhooks/whatsapp`.
2. **Razorpay:** a live account, then set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`; add a webhook to `/api/webhooks/razorpay` for `payment.captured` and `payment.failed`.
3. **Email:** a Resend key and a verified sender domain (`EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`).
4. **Support address:** replace `SUPPORT_EMAIL` in `web/src/pages/Legal.tsx`, and have the Terms and Privacy read by someone qualified.
5. **Hosting:** a paid always-on service (the free tier sleeps and pauses reminders), `APP_MODE=live`, a strong `JWT_SECRET`, `ADMIN_EMAILS`, and database backups.

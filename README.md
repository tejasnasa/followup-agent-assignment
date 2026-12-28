# Follow-Up Agent

ProcWing builds AI agents that run supply-chain back-office work. A person steps in only when a decision is needed. This assignment is a small version of one of them: an agent that chases overdue invoices by email.

## Live demo

**https://followup-agent-beta.vercel.app/workspace**

Deployed on Vercel (project `followup-agent`) with the Neon Postgres database connected through the Vercel integration. On the deployment outbound mail goes through real SMTP (`MAIL_TRANSPORT=smtp`) to an **Ethereal test account**: newly sent mail is delivered to Ethereal and its preview URL is linked from the `email_sent` row in **Activity** (turn on *Show technical details* in Demo controls); no customer receives real email because every seeded contact address is a plus-alias of that test inbox. Inbound replies use the simulator (`INBOUND_TRANSPORT=sim`). The workspace ships with the full Phase 8 demo run already loaded (produced in simulator mode). Open **Demo controls** (top right) to reset, start a run, change speed or fast-forward. Reply classification uses `DEEPSEEK_API_KEY` from the Vercel production environment.

**Interview walkthrough:** [`WALKTHROUGH.md`](WALKTHROUGH.md) — a crisp, showable route through the live demo, architecture, state machine and likely questions.

![Needs attention](docs/screenshots/needs-attention.png)

More screenshots: [All invoices](docs/screenshots/invoices.png) · [Inbound replies](docs/screenshots/inbound.png) · [Activity](docs/screenshots/activity.png)

## What you're given

- `invoices.csv`: 20 customers and 43 overdue invoices. The email addresses are placeholders; replace them with test inboxes you control.
- `playbook.json`: the follow-up sequence. A reminder on day 0, a follow-up on day 3 and a final notice on day 7, counted from when chasing starts.
- `sample_replies.md`: 41 replies customers might send, to test your agent with.

## What the agent does

### 1. Sends follow-ups
For each overdue invoice, send real emails following the playbook. Make the timing adjustable, so a full cycle can run in minutes, not days.

### 2. Reads replies
Read the customers' replies and match each reply to the right customer and invoice.

### 3. Acts on each reply

| The customer… | The agent… |
|---|---|
| Promises to pay | Records the promised date and amount and stops chasing. If the date passes without payment, the invoice goes to the workspace. |
| Disputes the invoice | Records the reason, stops chasing, and sends it to the workspace. |
| Says they've paid | Stops chasing and sends it to the workspace for someone to confirm the payment. |
| Says anything else | Logs it and continues the playbook. |

### 4. Flags silence
If the playbook runs out and the customer still hasn't replied, the invoice goes to the workspace.

## The workspace

A page where a person sees what needs their attention and acts on it.

**Needs attention:** every invoice the agent has handed over, showing the customer, invoice, amount, why it's there and what the customer said. A person can act on each one:
- *Says paid:* confirm the payment was received, or mark it not received so chasing resumes.
- *Dispute:* mark it resolved so chasing resumes, or close the invoice.
- *Promise date passed* or *no reply:* resume chasing, or close with a note.

**All invoices:** every invoice and its current status, such as chasing, promised, disputed, waiting for confirmation, paid or closed.

**Activity:** everything the agent did (emails sent, replies read, status changes), each with the reason.

## Submit

A repo with a README that explains how to run it and, briefly, how it works.

## Next round

A deep dive into your submission. We'll run it together, and you'll walk us through how you built it and why.

---

## Implementation status

**All nine phases of `plan.md` are complete** — scaffold/accounts (0), data model + seed (1), virtual clock + scheduler (2), outbound email (3), inbound reply ingestion + matching (4), reply classification + extraction + eval harness (5), reply outcomes + workspace actions (6), workspace UI at `/workspace` (7), scripted end-to-end demo (8) and Vercel deployment + README (9). With the default `MAIL_TRANSPORT=sim`, outbound messages are rendered and stored in the simulated outbox (`email_messages`) and nothing leaves the machine; set `MAIL_TRANSPORT=smtp` to send real mail. Inbound replies default to the simulator (`INBOUND_TRANSPORT=sim`); set `INBOUND_TRANSPORT=imap` to poll a real mailbox. Classification needs `DEEPSEEK_API_KEY`; without it replies are still ingested/matched and stored as `other` + `needs_review` (see Phase 5 below). Design decisions and edge cases are written up in [`docs/decisions.md`](docs/decisions.md); deep-dive talking points are in [`docs/walkthrough.md`](docs/walkthrough.md).

## Architecture

```mermaid
flowchart LR
  subgraph Fixtures
    CSV[invoices.csv]
    PB[playbook.json]
    SR[sample_replies.md]
  end

  subgraph Next["Next.js app (Vercel)"]
    WS["/workspace<br/>server components + actions"]
    TICK["POST/GET /api/tick<br/>advisory-locked pass"]
    SIM["POST /api/sim/reply<br/>(simulator)"]
  end

  subgraph DB["Neon Postgres"]
    INV[(invoices)]
    MAIL[(email_messages)]
    RM[(reply_matches / reply_analysis)]
    PS[(promise_schedule)]
    ACT[(activity_log)]
    RUN[(runs)]
  end

  subgraph Ext["External"]
    SMTP[SMTP / Ethereal]
    IMAP[IMAP mailbox]
    DS[DeepSeek flash<br/>JSON classification]
  end

  CSV --> SEED[seed] --> INV
  PB --> SEED
  SR --> SIM
  WS --> TICK
  WS -->|human actions| INV
  TICK -->|due steps| MAIL
  TICK --> SMTP
  TICK -->|poll unseen| IMAP
  IMAP --> MAIL
  SIM --> MAIL
  MAIL --> RM
  RM -->|classify| DS
  RM --> INV
  RM --> PS
  TICK --> PS
  TICK --> ACT
  WS --> ACT
  TICK <--> RUN
```

## State machine

```mermaid
flowchart TD
    NEW["NEW"] --> CHASING["CHASING"]
    CHASING -->|"promise to pay (record date + amount)"| PROMISED["PROMISED"]
    PROMISED -->|"promise date passes, not paid"| WS_PROMISE
    CHASING -->|"says paid"| WS_PAID
    PROMISED -->|"says paid"| WS_PAID
    CHASING -->|"dispute (record reason)"| WS_DISPUTE
    PROMISED -->|"dispute (record reason)"| WS_DISPUTE
    CHASING -->|"final step sent, no reply"| WS_NOREPLY
    CHASING -->|"anything else (log, continue playbook)"| CHASING

    subgraph WS["IN WORKSPACE (needs attention)"]
        WS_PAID["says_paid<br/>status: waiting_confirmation"]
        WS_DISPUTE["dispute<br/>status: disputed"]
        WS_PROMISE["promise_date_passed<br/>status: promised"]
        WS_NOREPLY["no_reply<br/>status: chasing"]
    end

    WS_PAID -->|"confirm payment"| PAID["PAID (terminal)"]
    WS_PAID -->|"not received, resume chasing"| CHASING
    WS_DISPUTE -->|"resolved, resume chasing"| CHASING
    WS_DISPUTE -->|"close"| CLOSED["CLOSED (terminal)"]
    WS_PROMISE -->|"resume chasing"| CHASING
    WS_PROMISE -->|"close with note"| CLOSED
    WS_NOREPLY -->|"resume chasing"| CHASING
    WS_NOREPLY -->|"close with note"| CLOSED

    classDef ws fill:#fff4e5,stroke:#d97706,color:#7c2d12
    class WS_PAID,WS_DISPUTE,WS_PROMISE,WS_NOREPLY ws
```

`status` ∈ `new | chasing | promised | disputed | waiting_confirmation | paid | closed`; `attention_reason` ∈ `null | says_paid | dispute | promise_date_passed | no_reply`. "In the workspace" means `attention_reason != null` and not yet acted on. See [`docs/decisions.md`](docs/decisions.md) for the transitions and edge cases in detail.

What is in place:

- Next.js 16 (App Router) + shadcn/ui scaffold, TypeScript, Tailwind.
- Neon Postgres project provisioned through Vercel and linked to the Vercel project `followup-agent` (free plan). `vercel env pull` writes `DATABASE_URL` and `DATABASE_URL_UNPOOLED` into `.env.local`; `.env.example` lists every variable used across the plan.
- `db/schema.ts` + generated SQL migrations in `drizzle/` for all eight tables: the seven core tables `invoices`, `playbook_steps`, `email_messages`, `reply_analysis`, `promise_schedule`, `activity_log`, `runs`, plus the Phase 4 `reply_matches` join table so one inbound reply can link to one or many invoices. Statuses/reasons/directions/match outcomes are TypeScript constants in `lib/domain.ts`, backed by Postgres `CHECK` constraints; indexes, foreign keys and amount/date checks are in the migrations too. `0001_phase2_scheduler.sql` adds `runs.virtual_offset_seconds`, `invoices.resume_requested_at` and a partial unique index allowing only one active run. `0002_*.sql` makes `email_messages.invoice_id` nullable for inbound mail and adds `source`, `uid`, `raw_message`, `match_status`, `match_basis`, `match_reason` and a partial unique index on `(source, uid)`. `0003_*.sql` adds Phase 5 `reply_analysis` columns `promised_date_approximate`, `secondary_signals_json`, `quoted_evidence` and `needs_review`.
- `data/` holds the read-only fixtures (moved from the repo root): `invoices.csv`, `playbook.json`, `sample_replies.md`, plus `inboxes.example.csv`.
- Seed pipeline (`lib/seed-plan.ts` pure + `scripts/seed.ts` CLI): validates the CSV/JSON, replaces every placeholder email with a test address, and resets + inserts everything in one transaction. Re-running is idempotent.
- Phase 2 scheduler: one virtual clock (`lib/clock.ts`), template rendering with Indian INR grouping (`lib/template.ts`), idempotent serialized tick (`lib/scheduler/tick.ts`), admin run controls (`lib/scheduler/run.ts`), API routes (`/api/tick`, `/api/admin/*`) and run controls on `/workspace` with a 10s heartbeat while a run is active (`/` redirects to `/workspace`).
- Phase 3 outbound mail (`lib/mail/`): pluggable `MailAdapter` with two transports:
  - `SimulatedMailAdapter` (`MAIL_TRANSPORT=sim`, default): no network; the scheduler writes rendered messages only to `email_messages`.
  - `SmtpMailAdapter` (`MAIL_TRANSPORT=smtp`): real delivery through Nodemailer with pooled connections, explicit `Message-ID` / `In-Reply-To` / `References` headers, and the transport-returned `Message-ID` stored in `email_messages`.
  - Deterministic Message-ID per `(invoice, step, attempt)`, subjects always keep the invoice number, and every successful send logs `email_sent`. Transient SMTP failures (4xx responses, connection/timeout/DNS errors) retry with exponential backoff (default 3 tries, 500 ms base; tunable with `SMTP_MAX_ATTEMPTS` / `SMTP_RETRY_BASE_MS`); permanent failures (5xx, auth) fail fast. A send that still fails leaves no outbound row — the step stays unsent — logs `email_failed`, and is retried on the next tick.
- Phase 4 inbound replies (`lib/inbound/`):
  - **IMAP poller** (`pollImapInbox`, `ImapFlowInboxFetcher`): with `INBOUND_TRANSPORT=imap`, the 10-second `/api/tick` heartbeat also fetches unseen mail, stores the raw RFC822 source and IMAP UID in `email_messages`, matches it, and marks successfully ingested messages `\Seen`. A crash between storage and mark-seen is safe: redelivery dedupes on Message-ID and on `(source, uid)`.
  - **Simulator**: `POST /api/sim/reply` and `npm run sim:reply` accept structured JSON (`from`, `to`, `subject`, `body`, `inReplyTo`, `references`, `messageId`, `uid`, `receivedAt`) or raw RFC822 `raw`/`rawMessage`, then feed the exact same ingest + matching pipeline. The endpoint returns `403` when `INBOUND_TRANSPORT=imap`.
  - **Deterministic matching priority** (`lib/inbound/match.ts`): (1) `In-Reply-To`/`References` → outbound invoice mail via stored Message-IDs; (2) `INV-\d+` in subject/body → invoice must exist and belong to the sender's customer (an unknown sender may only rely on a `Re:`/`Fwd:` subject or quoted thread text); (3) sender address → the customer's open invoices: exactly one links directly, several become `needs_classifier` candidate links; (4) everything else is `unmatched`.
  - **Multi-invoice replies** (#11 `INV-109/110/111`, #32 `INV-132/133/134`) create one inbound row plus one `reply_matches` row per invoice. Unknown/new senders (#15) can match through thread headers/quoted context, are logged with `senderKnown: false`, and never change `invoices.contact_email`.
  - Every ingest logs one `reply_received` activity with the outcome and links; unmatched replies are explicitly logged and shown in the workspace **Inbound replies** view (`/workspace?view=inbound`, with match status/basis/reason) for a human.
  - Shared `lib/message-id.ts` helpers normalise Message-IDs, addresses, invoice numbers and quoted text; `mailparser` parses real RFC822/MIME messages.
- Phase 5 reply classification (`lib/classify/`):
  - One DeepSeek JSON-mode call per reply through the `openai` SDK (``DEEPSEEK_MODEL=deepseek-flash` by default, `thinking` disabled), validated with a strict Zod schema and normalized to `classification`, `confidence`, `target_invoices`, `promised_date_raw`, `promised_amount_inr`, `paid_claim_amount_inr`, `reason_text`, `secondary_signals` and `quoted_evidence`.
  - Deterministic IST date resolution (`lib/classify/dates.ts`) stores raw text + resolved date + approximate flag; past dates flag immediate alert (sample #36 `24th December` → `2026-12-24`, past).
  - Low-confidence or schema failures retry once, then fall back to `other` + `needs_review` with a visible note; same safe fallback on provider/config failure. Token usage and estimated USD cost (current DeepSeek flash peak/off-peak pricing, including cache-hit/miss input) are recorded on every result in `reply_analysis.model_raw_json._meta` and the `reply_classified` activity metadata.
  - Shared `ingestAndClassifyReply` is used by the simulator endpoint, CLI and IMAP poller; `/api/tick` and page visits also sweep up bounded unclassified replies. One `reply_classified` activity is logged per new analysis; duplicate delivery/model retry does not re-log.
  - `tests/replies.expected.json` hand-labels all 41 sample replies and `npm run eval` scores classification (gate ≥95%), target invoices (gate 100%), dates/amounts/signals, tokens and cost with a hard **$0.50** cap. `npm run eval -- --dry-run` validates all fixtures, labels and dates without spending money or needing a key; the live benchmark run itself requires `DEEPSEEK_API_KEY`.
- Phase 6 reply outcomes and workspace actions (`lib/outcomes/`, `lib/workspace/`, `app/actions.ts`):
  - `applyOutcome(invoice, analysis, reply)` in `lib/outcomes/apply-outcome.ts` is a pure, unit-tested state-transition planner; persistence runs in the same transaction that stores `reply_analysis` so a reply cannot be classified without its invoice transition. Every transition logs `status_changed` and/or `handed_over` with the classification reason and reply id.
  - **promise_to_pay** → `chasing → promised`: stores the resolved date and promised amount (defaults to the full invoice amount when unspecified; explicit partial promises keep the stated amount), creates one `promise_schedule` at the promised date 09:00 IST, stops chasing and deactivates any prior active promise for that invoice. A promise with no date stays `promised` with a schedule at receipt + 3 days for the single chase-for-date check; if still unpaid/undated the scheduler hands it to the workspace as `promise_date_passed`. A resolved date already in the past (sample #36 `24th December`) hands over immediately (`promise_date_passed`, schedule `alerted`). Partial-payment claims stay in `reply_analysis.paid_claimed_amount_inr` and in activity metadata — no allocation is invented.
  - **dispute** → `disputed` + `attention_reason = dispute`, attaches to the workspace; **paid** → `waiting_confirmation` + `attention_reason = says_paid`, captures the claimed amount and extracts UTR/reference into the reason when present; both stop chasing and clear any pending resume. **other** keeps the current status/attention and lets the playbook continue on its original schedule. Human-confirmed `paid` and `closed` invoices are terminal (late replies are still logged/classified but never silently reopen them).
  - **Latest reply wins:** a newer actionable reply supersedes an earlier dispute/promise/says-paid item (sample #4 paid replaces #3 dispute on INV-103); superseded active promises become `met`. All replies remain stored, and `getLatestRepliesByInvoice` / `listAttentionItems` always resolve each invoice's newest matched reply so the workspace shows both the customer's exact original text and the agent's one-line summary.
  - **Workspace actions** (`performWorkspaceAction` + `app/actions.ts` server actions, all logged as `human_action` with actor `human`): `says_paid → confirm` marks `paid` and clears attention (summary `Payment confirmed by <user>`); `says_paid → not received` resumes chasing; `dispute → resolved` resumes chasing; `dispute → close` requires a note and stores `closed_note`; `promise_date_passed / no_reply → resume` resumes chasing; and either can `close` with a required note. Resume actions set `resume_requested_at` to the current virtual instant, so the next tick sends the next unsent playbook step immediately (or a fresh final notice after the reissue delay when all steps were already sent).
  - Confident classifier resolution of a `needs_classifier` sender-candidate reply promotes the chosen invoice(s) to matched links (`basis = classifier`); low-confidence/fallback remains untouched for human review.
  - Replay verification: all 41 sample replies applied in order to seeded invoices produce the expected final states for all 43 invoices — 19 `promised` (one of which, INV-138, is already `promise_date_passed` for the past 24 Dec date), 7 `disputed`, 7 `waiting_confirmation` (`says_paid`), 10 `chasing`, with 15 workspace items (7 says-paid, 7 disputes, 1 passed promise), 19 promise schedules and latest-reply-wins verified on INV-103. All eight workspace action types are verified, including note validation, immediate resume sends, and promise-date close.
- Phase 7 workspace UI (`app/workspace/page.tsx`, `components/workspace/`, `lib/workspace/`):
  - `/` redirects to `/workspace`; one server-rendered dashboard (`getWorkspaceDashboard`) feeds four tabs: **Needs attention**, **All invoices**, **Inbound replies** and **Activity**. The default view is written as the product an AR team would use: a plain "Receivables" header, status counters (Needs attention, Chasing, Promised, Disputed, Awaiting confirmation, Paid or closed), and no simulation wording or engineering detail in the page. Any visit fires one tick after the response (`after()`), and an active run heartbeats `/api/tick` every 10s, refreshing the page.
  - **Needs attention**: oldest handover first in a responsive 1/2-column card grid; each card shows customer, contact, invoice no, amount, due date, reason badge (Says paid / Dispute / Promise date passed / No reply), status pill, time in queue, promised date/amount when relevant, the customer's exact latest reply (verbatim) plus the agent's one-line summary. Actions follow the reason: says-paid → Confirm payment received / Payment not received (resumes chasing); dispute → Dispute resolved (resumes chasing) / Close dispute with note; promise-date-passed and no-reply → Resume chasing / close with a required note. Every action calls the Phase 6 server action (`app/actions.ts`), logs `human_action` with the operator name (editable, remembered in `localStorage`) and refreshes immediately.
  - **All invoices**: all 43 invoices with status pill, next follow-up and due time (`computeNextStep`, mirrors the scheduler: playbook step, final reissue, no-reply check or promise check, flagged "Due now" when overdue), promised date/amount, closed note and last activity; status filter chips + search over invoice/customer/contact/email.
  - **Inbound replies**: every inbound reply newest first with sender, subject/body, match status/reason, classification, resolved dates and amounts, and linked invoices (matched/candidate) — unmatched, needs-classifier and needs-review replies are highlighted and filterable so they are never silently dropped.
  - **Activity**: reverse-chronological audit trail with one timestamp, actor badge (agent/human), friendly event label, invoice/customer, summary and reason; filters for invoice, customer and free-text search.
  - **Demo controls** (`components/workspace/demo-controls.tsx`, shadcn `Sheet`): tucked behind a "Demo controls" button in the header so the simulator isn't the hero. Contains the simulation clock (virtual now, run day, speed, real seconds per virtual day), Start run, Tick now, Reset run, speed presets (real time / 60× / 2880× / 86,400×), fast-forward +1h/+1d/+3d/+4d and jump-to-time. When the time scale is not 1× a small "Demo clock · 2880× · <time>" pill appears in the header so the reviewer can see simulation is active. A "Show technical details" checkbox (persisted in `localStorage`, `hooks/use-demo-details.ts`) turns on raw event codes, virtual + real timestamps, classifier confidence/signals/source-UID, match basis and simulator hints across the views; it is off by default.
- Tests: 145 unit tests (seed plan, virtual clock, templates, mail config/retry/SMTP, Phase 4 helpers/parser/matcher + all 41 sample-reply fixtures, Phase 5 schema/prompt/cost/classifier fallbacks/eval scoring + dates, Phase 6 pure outcome transitions/schedules/UTR extraction, Phase 7 next-step/format helpers) and 18 destructive Postgres integration tests (2 seed + 6 scheduler + 5 Phase 4 ingestion/IMAP-poller + 2 Phase 5 classification persistence/pending sweep + 2 Phase 6 41-reply replay/latest-reply-wins/workspace-actions + 1 Phase 7 workspace dashboard/action-refresh; skipped unless `TEST_DATABASE_URL` is set). The mail unit suite runs real Nodemailer SMTP delivery against an in-process local SMTP sink; the IMAP poller, evaluator/classifier and Phase 6 fixture classifier are tested through injectable client/fetcher seams.
- Dependencies: `pg` + Drizzle, `nodemailer`, `imapflow`, `mailparser`, `openai`, `zod`, `vitest`; `openai` powers Phase 5 DeepSeek classification.

### Run it locally

Requires Node 24+ and npm.

```bash
npm install
# Either pull the Neon env vars (needs `vercel link --project followup-agent` once):
vercel env pull .env.local
# ...or copy .env.example to .env.local and fill DATABASE_URL / DATABASE_URL_UNPOOLED.

npm run db:migrate   # apply drizzle/ migrations (uses DATABASE_URL_UNPOOLED)
npm run db:seed      # reset + load 43 invoices / 20 customers / 3 playbook steps
npm run demo         # one command: seed → run → 41 replies → handovers → workspace actions (see Phase 8)
npm run dev          # workspace at http://localhost:3000/workspace
npm test             # unit tests; DB integration tests are skipped by default
```

`npm run demo` needs `DEEPSEEK_API_KEY` in `.env.local` (for live classification)
and is destructive to the app tables in `DATABASE_URL` (it re-seeds them). It
forces the simulated mail transport unless you pass `--real-mail`. `npm run
demo -- --reset` returns to a clean seeded state.

To also run the destructive integration tests (they **truncate** the database in `TEST_DATABASE_URL`):

```powershell
# PowerShell
$env:TEST_DATABASE_URL = "<unpooled Neon or local Postgres URL>"; npm test
```

```bash
# bash
TEST_DATABASE_URL="postgresql://..." npm test
```

The integration suite runs against a remote Neon database one file at a time and can take a few minutes because of network latency.

### Phase 2: how the virtual clock and tick work

**Clock.** `lib/clock.ts` is the only source of "now" for scheduling:

```
virtualNow = startedAtReal + virtualOffsetSeconds + (realNow − startedAtReal) × timeScale
```

- `TIME_SCALE` is read from the environment for the first run (default **2880**: 1 virtual day = 30 real seconds; `1` = real time; `86400` = 1 virtual day per real second). It can also be changed at runtime; a speed change preserves the current `virtualNow` exactly, and fast-forward adds to `virtualOffsetSeconds`, so the clock never jumps backwards.
- Step due time for a chasing invoice is `chase_started_at + day × 24h` on that virtual clock (playbook days 0, 3, 7).
- All app timestamps that describe business time (`sent_at`, `alert_at`, `attached_at`, `virtual_ts`, …) are virtual; `activity_log.real_ts` and `runs.started_at_real` are real.

**Tick — `POST /api/tick`.** One idempotent pass, serialized across serverless instances with `pg_try_advisory_xact_lock`: a concurrent tick returns `status: "busy"` and writes nothing. It is triggered by:
- any visit to `/workspace` (`after()` fires a tick after the response),
- the 10-second heartbeat while the page is open,
- the **Tick now**, **Fast-forward** and **Start run** buttons,
- and is called by the Vercel Cron backstop in `vercel.json` (`GET /api/tick`, daily on Hobby).

Each pass handles all due work in one transaction:
1. **Send due steps** for `chasing` invoices with `attention_reason = null`: sends the first unsent playbook step once its virtual due time is reached, and catches up every overdue step if the clock was fast-forwarded. Emails are rendered from `playbook.json` (`{contact_name}`, `{invoice_no}`, `{amount_inr}` with Indian grouping like `4,49,460`, `{due_date}` as `30 Nov 2026 (2026-11-30)`) with deterministic Message-IDs (`<inv-101.step-1@followup.agent>`, retries `.r2`) and `In-Reply-To` / `References` headers threading each invoice's mail. Every successful send is logged as `email_sent`; failed sends are logged as `email_failed` and leave the step unsent for the next tick. Delivery goes through the configured `MailAdapter` (see Phase 3 below).
2. **Promise check**: active `promise_schedule` rows with `alert_at <= virtualNow` on a `promised` invoice with no attention are handed over with `attention_reason = promise_date_passed` (invoice status stays `promised`) and the schedule becomes `alerted`; logged as `promise_date_passed`.
3. **Silence check**: when the final playbook step (day 7) was sent, a **24h virtual grace** has elapsed with no actionable reply, and the invoice is still `chasing` with no attention and no pending resume → `attention_reason = no_reply` (status stays `chasing`), logged as `handed_over`.
4. **Resume support** (`invoices.resume_requested_at`, set by the workspace actions in Phase 6): if unsent steps remain, the next unsent step is sent immediately regardless of day; if every step was already sent, a fresh final notice is sent **24h after resume** (`.r2` Message-ID threaded onto the existing thread) and the silence grace restarts from that new notice. While a resume is pending, an old final notice cannot re-flag `no_reply`.

Idempotency comes from the single-transaction pass + advisory lock + deterministic Message-IDs; restarting the server or ticking twice at the same virtual instant never double-sends.

**Admin controls** live in the header **Demo controls** sheet on `/workspace` and are exposed as JSON `POST` routes:

| Route | Body | Effect |
|---|---|---|
| `POST /api/admin/start` | optional `{ "timeScale": 2880 }` | Idempotent: returns the active run if one exists. Otherwise creates a run (using `TIME_SCALE` if omitted) and moves all `new` invoices to `chasing` with `chase_started_at = virtual start`; logs `run_started` + 43 `status_changed`. Does **not** tick by itself. |
| `POST /api/admin/reset` | none | Marks active runs `reset`, truncates `email_messages` / `reply_analysis` / `promise_schedule` / `activity_log` (restart identity), and returns all invoices to `new` with chase/attention fields cleared. Keeps invoices, customers and playbook. |
| `POST /api/admin/speed` | `{ "timeScale": 2880 }` (must be > 0) | Changes speed while holding `virtualNow` constant; logs `human_action`. |
| `POST /api/admin/fast-forward` | exactly one of `{ "to": "<ISO timestamp>" }` or `{ "seconds": <virtual seconds> }` | Jumps the virtual clock forward; target must be after current virtual time; logs `human_action`. Tick separately (the buttons do both). |
| `POST /api/tick` | none | Runs one scheduler pass. |
| `GET /api/tick` | none (or `Authorization: Bearer $CRON_SECRET` when set) | Same pass for Vercel Cron. |

Each `/api/admin/*` and tick takes the same advisory lock, so admin actions cannot race a tick. Invalid inputs return `400` with `{ ok: false, error: { code, message } }`; missing active run returns `409`.

**Demo at default 2880×** (1 virtual day = 30 real seconds): click **Start run** (or `POST /api/admin/start` then `/api/tick`) → day-0 reminders go out immediately; click **+3d** → day-3 follow-ups; **+4d** → day-7 final notices; **+1d** → all 43 invoices are handed over as `no_reply` (24h grace elapsed). 129 outbound emails total, in about 4 minutes of real time if you let the 10s heartbeat run untouched, or in seconds with the fast-forward buttons. **Reset run** returns to a clean seeded state.

At the default `MAIL_TRANSPORT=sim`, "send" means writing to the `email_messages` simulated outbox and logging activity. With `MAIL_TRANSPORT=smtp`, the same tick sends real email (see below). Reply classification and its eval harness are in Phase 5 below; the workspace actions/views are Phases 6–7, the scripted demo is Phase 8 and the Vercel deployment is Phase 9.

**Vercel Cron backstop (`vercel.json`).** `/api/tick` also accepts `GET` for Vercel Cron (`0 5 * * *` — the Hobby plan allows one run per day; the visit/heartbeat ticks are what drive the live demo). When `CRON_SECRET` is set in the environment, `GET /api/tick` requires `Authorization: Bearer <CRON_SECRET>` (Vercel sends it automatically); `POST /api/tick` stays open for the heartbeat and buttons. `GET` without `CRON_SECRET` behaves exactly like `POST`.

### Phase 3: outbound email, threading and retries

Set the transport in `.env.local` (or the deployment environment):

| Variable | Default | Meaning |
|---|---|---|
| `MAIL_TRANSPORT` | `sim` | `sim` = simulated outbox only, `smtp` = real Nodemailer delivery |
| `SMTP_HOST` | required for `smtp` | SMTP server hostname |
| `SMTP_PORT` | `587` | SMTP port (`465` defaults `SMTP_SECURE=true`) |
| `SMTP_SECURE` | `false` (`true` for port 465) | Implicit TLS (`true` for 465, usually `false` + STARTTLS on 587) |
| `SMTP_USER` / `SMTP_PASS` | none | SMTP auth (omit for unauthenticated local sinks such as Mailpit) |
| `SMTP_FROM` (or `EMAIL_FROM`, which wins) | `Accounts Receivable <accounts@followup.agent>` | From header/envelope sender |
| `SMTP_MAX_CONNECTIONS` | `4` | Pooled SMTP connections and max concurrent invoice chains per tick |
| `SMTP_MAX_ATTEMPTS` | `3` | Total tries per email, including the first |
| `SMTP_RETRY_BASE_MS` | `500` | First retry delay; doubles each retry (`500`, `1000`, …) |

How a send works (`lib/mail/`, `lib/scheduler/tick.ts`):

1. The scheduler computes the reserved Message-ID `<inv-<no>.step-<n>@followup.agent>` (or `.r2` for a fresh final notice after resume), `In-Reply-To` = the previously stored Message-ID for that invoice, and `References` = the thread so far. All are passed explicitly to the adapter.
2. `SmtpMailAdapter` sends via Nodemailer with `Message-ID`, `In-Reply-To`, `References`, and `Date` set from the virtual send time. The returned `info.messageId` is what gets stored in `email_messages`; later steps in the thread reference that stored value. Subjects keep the invoice number (`Payment reminder: INV-101`, etc.).
3. On success the outbound `email_messages` row and an `email_sent` activity entry are written inside the tick's transaction. For preview-catching transports such as Ethereal, the transport's preview URL is returned as `emailsSent[].previewUrl` and stored in the activity metadata; the `/workspace` Activity view shows an **Open Ethereal preview** link. On failure after retries the outbound row is **not** written, so the step is still unsent and the same reserved Message-ID is tried again on the next tick. An `email_failed` activity entry records the step, `tries`, transient/permanent flag, error code/response code, and `willRetry: true`. Later steps for that invoice wait so they never thread onto a message that was not sent.
4. Transient failures (SMTP 4xx responses, connection/socket/timeout/DNS errors, or errors marked transient) retry with exponential backoff within the tick; permanent failures (5xx, `EAUTH`, malformed message, unknown errors) fail fast. Connects/retries use bounded per-invoice concurrency across different invoices while an invoice's own steps stay strictly sequential.

To test real delivery into a test inbox:

1. Put the inbox in `TEST_INBOX=you@your-test-domain.test` (plus-aliases are derived per customer) or copy `data/inboxes.example.csv` to `data/inboxes.csv`, then run `npm run db:seed`. Placeholder/example domains are rejected by seed.
2. Fill `MAIL_TRANSPORT=smtp`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` in `.env.local`.
3. Run `npm run dev`, click **Start run** (or `POST /api/admin/start` then `/api/tick`), and advance virtual time with the fast-forward buttons. The test inbox should receive the three templated emails per invoice with matching `Message-ID` / `In-Reply-To` / `References` headers and the invoice number in each subject.
4. With `MAIL_TRANSPORT=sim` nothing leaves the machine; the same run only fills `email_messages`.

**Ethereal option (capture + previews).** A public Ethereal account works over SMTP (`smtp.ethereal.email`, usually port `587`, `SMTP_SECURE=false`), is free, and allows up to 200 messages/hour — enough for the 129-email demo. It does not deliver to a real mailbox or accept inbound replies; instead, every send returns a public preview URL (`https://ethereal.email/message/...`) that the tick and Activity table surface as **Open Ethereal preview**. Generate credentials with Nodemailer's `createTestAccount()`, put the generated address in `TEST_INBOX` and as the SMTP user/from address, then `npm run db:seed`. Ethereal deletes previews after a few hours.

### Phase 4: reading replies, invoice matching and unmatched review

Inbound transport is selected by `INBOUND_TRANSPORT` (default `sim`):

| Variable | Default | Meaning |
|---|---|---|
| `INBOUND_TRANSPORT` | `sim` | `sim` = inject through endpoint/CLI; `imap` = poll unseen mail from a real mailbox |
| `IMAP_HOST` | required for `imap` | IMAP server hostname |
| `IMAP_PORT` | `993` | IMAP port |
| `IMAP_SECURE` | `true` (for 993) | Implicit TLS; set `false` with STARTTLS ports such as `143`/`1143` |
| `IMAP_USER` / `IMAP_PASS` | required | Mailbox credentials |
| `IMAP_MAILBOX` | `INBOX` | Mailbox to poll |

**Simulator endpoint.** With `INBOUND_TRANSPORT=sim`, `POST /api/sim/reply` accepts either structured JSON:

```bash
curl -X POST http://localhost:3000/api/sim/reply -H "Content-Type: application/json" -d '{
  "from": "Rakesh Sharma <agent+sharma-traders@your-test-inbox.test>",
  "subject": "Re: Payment reminder: INV-101",
  "body": "We will release payment by 30th December.",
  "inReplyTo": "<inv-101.step-1@followup.agent>",
  "references": "<inv-101.step-1@followup.agent>"
}'
```

or raw RFC822 in `raw` / `rawMessage` (same parser as IMAP). It returns the stored reply id, match status/basis/reason, linked/candidate invoices, `senderKnown` and activity id. Re-injecting the same Message-ID or same `(source, uid)` is an idempotent `duplicate` result. When `INBOUND_TRANSPORT=imap` the endpoint is disabled with `403`.

**Simulator CLI.** `npm run sim:reply -- --sample 1` injects a sample reply from `data/sample_replies.md` using the seeded customer's email and step-1 threading headers (the CLI also supports `--sample 11,32`, `--json '{...}'`, `--json-file reply.json`, `--raw-file message.eml`, or individual `--from/--subject/--body/--in-reply-to/--references` flags). This is the quickest Phase 4 demo: start a run (so step-1 Message-IDs exist), inject a sample, and refresh `/workspace?view=inbound`.

**IMAP poller.** When `INBOUND_TRANSPORT=imap`, `POST /api/tick` runs the normal outbound tick and then one bounded poll of unseen messages. The `/workspace` page-visit `after()` hook and the 10-second heartbeat while a run is active both hit `/api/tick`; a busy tick (`status: "busy"`) skips the poll. For each unseen message the poller parses the raw RFC822 source (`mailparser`), ingests it with the original raw source + IMAP UID, then marks successfully handled messages `\Seen`. If the process dies after storing a reply but before marking it seen, the next poll sees it again and dedupes by Message-ID or `(source, uid)`. IMAP connection/config errors are reported in the tick response as `inbound.status = "error"` without failing the outbound tick.

**How matching works (`lib/inbound/match.ts`, strict priority):**

1. **Thread headers** — `In-Reply-To` / `References` Message-IDs are looked up against stored outbound `email_messages.message_id`; every matched outbound invoice is linked (`basis: "thread"`). This is how multi-invoice replies link all invoices.
2. **Invoice numbers** — `INV-\d+` in subject/body, deduped, must exist and belong to the sender's customer. Valid mentions become matched links; invalid/foreign mentions are ignored when there is at least one valid one, otherwise the reply is `unmatched` (never silently falls through to a sender guess). An unknown sender may only use a number from a `Re:`/`Fwd:` subject or quoted thread text (`basis: "quoted_thread"`); new-text-only numbers from an unknown address are not trusted.
3. **Sender address** — normalized against `invoices.contact_email`; among the customer's **open** invoices (not `paid`/`closed`): exactly one → matched (`sender_single_open`); several → `needs_classifier` with all open invoices stored as `candidate` links (`sender_candidates`) for the Phase 5 classifier; none → unmatched.
4. **Fallback** — any unresolved mail is stored with `match_status = "unmatched"`, no invoice link, and a `reply_received` activity whose summary/reason says why; it is visible in the workspace for a human.

**Multi-invoice linking and storage.** Every inbound message is one `email_messages` row (`direction = "in"`, `invoice_id` = primary matched invoice or null, plus `source`, `uid`, `raw_message`, `match_status`, `match_basis`, `match_reason`). `reply_matches` stores one row per linked invoice (`role = "matched"` or `"candidate"`, unique per reply+invoice). For example sample #11 links `INV-109`, `INV-110`, `INV-111` to one reply; sample #32 does the same for `INV-132/133/134`. One `reply_received` activity is logged per ingested reply; duplicates write nothing.

**Unknown/new sender safety.** Sample #15 comes from a new AP address not on file. It matches `INV-115` via thread/quoted context, logs `senderKnown: false` with a summary noting the contact on file is unchanged, and ingestion never updates `invoices.contact_email`. Only a human action in the Phase 6 workspace should change customer records.

**Unmatched workspace view.** The workspace **Inbound replies** view (`/workspace?view=inbound`) lists recent replies, source/UID, sender, subject/body, match status/basis and linked invoices (matched or candidate) or an explicit unmatched notice with the reason, plus each reply's classification, confidence, dates/amounts and review flag. Unmatched, needs-classifier and needs-review replies are highlighted and filterable; their counts appear in the header line and tab badge. No live IMAP mailbox was available during development (Ethereal captures outbound previews only, not inbound replies), so the IMAP path is covered by parser/unit tests, the injectable-fetcher integration test, and live simulator injection; a real mailbox requires setting the `IMAP_*` variables above and a test inbox with IMAP access.

### Phase 5: reply classification, extraction and evaluation

Classification runs automatically after ingest/matching in `POST /api/sim/reply`, `npm run sim:reply`, the IMAP poller, and via the bounded pending sweep in `/api/tick` and page visits. Configure in `.env.local` / deployment:

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEEK_API_KEY` | required for live classification | DeepSeek API key (OpenAI-compatible endpoint) |
| `DEEPSEEK_MODEL` | `deepseek-flash` | Current DeepSeek flash model (legacy `deepseek-chat` retired/redirected) |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | OpenAI-format base URL |
| `CLASSIFIER_CONFIDENCE_THRESHOLD` | `0.6` | Below this: retry once, then `other` + needs review |
| `CLASSIFIER_MAX_TOKENS` | `700` | Output cap (JSON classification is small; thinking disabled) |
| `CLASSIFIER_TIMEOUT_MS` | `30000` | Per-request timeout |
| `EVAL_BUDGET_USD` | `0.5` | `npm run eval` hard cap in USD (values above `0.50` are clamped) |

**One call per reply, validated.** `lib/classify/deepseek.ts` sends a system prompt (label definitions, partial/TDS/multi-invoice/conditional/contact-handoff rules, untrusted-data injection warning, few-shot examples) plus a JSON user payload with the reply and invoice context, using `response_format: { type: "json_object" }`, `temperature: 0`, and `thinking: { type: "disabled" }` (with SDK retries disabled so our retry count is exact). DeepSeek's output is parsed as JSON and validated by a strict Zod schema (`lib/classify/schema.ts`), which normalizes invoice numbers/signals and accepts Indian-formatted amount strings. Results and token/cost metadata are stored in `reply_analysis`.

**Retry and safe fallback.** A schema failure, low-confidence answer or provider error gets **one** retry (a second model call, with a targeted retry instruction). If it still fails, or the confidence stays below the threshold, the reply is stored as `classification = other`, `needs_review = true`, a `Needs human review (...)` reason, and a `reply_classified` activity flagged for review; unmatched candidate invoices are not resolved by a fallback. If `DEEPSEEK_API_KEY` is missing, ingest/matching still succeeds and the reply falls back the same way, so no reply is lost.

**Deterministic dates (`lib/classify/dates.ts`).** The model extracts only the raw phrase (e.g. `30th December`, `this Friday`, `kal tak`, `next week`, `month end`, `end of January`, `15 more days`, `mid-January`, `24th December`); code resolves it in IST relative to receipt time and stores raw + resolved date + approximate flag + past flag. Examples relative to the sample receipt date Fri 25 Dec 2026: `30th December` → 2026-12-30; `this Friday` → 2027-01-01; `5th Jan` → 2027-01-05; `kal tak` → 2026-12-26; `next week` → 2027-01-01 (approx); `month end` → 2026-12-31; `end of January` → 2027-01-31; `24th December` → 2026-12-24 (past → Phase 6 immediate alert). Unit tests cover every promised/date phrase in the sample replies.

**Evaluation harness.** `tests/replies.expected.json` hand-labels all 41 replies (classification, target invoices, date raw/resolved/approximate/past, amounts, secondary signals). `scripts/eval.ts` builds cases from `data/sample_replies.md` + the fixture invoices and runs the real classifier, reporting per-case pass/fail, classification and target-invoice accuracy, date/amount/signal accuracy, token usage and estimated USD cost. It hard-stops before a call whose conservative per-reply reservation could exceed the cap (default and maximum **$0.50**). Pass gate: all 41 evaluated with classification ≥95% and target invoices 100%.

```bash
npm run eval -- --dry-run   # validates 41 fixtures/labels/dates; no key, no spend
npm run eval                # live DeepSeek run; needs DEEPSEEK_API_KEY in .env.local
npm run eval -- --model deepseek-flash --budget 0.50
```

Live evaluation with `DEEPSEEK_API_KEY` configured and `deepseek-flash` passed all 41 replies: classification 41/41 (100%, gate ≥95%), target invoices 41/41 (100%, gate 100%), promised dates 41/41, amounts 41/41, secondary signals 41/41. One primary model call per reply (no retries were needed); total tokens 195,626 prompt + 4,227 completion = 199,853; estimated cost **$0.005538** against the $0.50 cap.

### Phase 8: scripted end-to-end demo

`npm run demo` (`scripts/demo.ts`) runs the whole story from a clean, re-seeded
database to a populated workspace in a few minutes, driving the real
production pipeline (scheduler, simulator ingest/matching, live DeepSeek
classification, outcome application and workspace actions). It freezes its
real-time reference so the virtual timeline is deterministic even though live
classifier calls take a few seconds each, forces the simulated mail transport
unless `--real-mail` is passed, and prints a check mark for every Phase 8
acceptance item. Use `npm run demo -- --reset` to return to a clean seeded
state (`resetRun`: active run marked reset, emails/activity/replies/promises
wiped, invoices back to `new`).

What the script does:

1. **Seed** 43 invoices / 20 customers / 3 playbook steps; start a run at
   4320× (1 virtual day = 20s); tick → 43 day-0 reminders.
2. **Day 0 replies** (19 samples) injected with their step-1 thread headers:
   promise, dispute + "already paid" supersede (INV-103), paid, rate dispute,
   "other" replies including auto-reply #35 and out-of-office #10, and the
   past-date promise #36. Asserts #4 supersedes #3, and #35/#10 stay `chasing`.
3. **+3 days**, tick → 33 day-3 follow-ups (including INV-137 and INV-108, so
   auto-reply/OOO did not stop chasing); 15 more replies arrive.
4. **+4 days**, tick → 20 day-7 final notices (INV-137 and INV-108 get theirs
   too); the remaining 7 replies arrive, including multi-invoice #11 and #32.
5. **+1 day**, tick → 10 `no_reply` handovers after the 24h silence grace, and
   any promises whose date passed by then are flagged. Asserts all 41 replies
   matched, classified and none needs review.
6. **Promise-date path**: asserts INV-117 (#17 "Will be paid on 31st") is in the
   workspace as `promise_date_passed` once its promised date passes (the script
   jumps the clock past the resolved date if needed).
7. **Human actions** (all eight action types): resume a `no_reply` invoice →
   after 24h a fresh final notice with a `.r2` Message-ID; confirm a `says
   paid` invoice → `paid`; mark another not received → chasing; resolve a
   dispute → chasing; close a dispute with a note; resume a `promise_date_passed`
   invoice; close another `promise_date_passed` invoice with a note; close a
   `no_reply` invoice with a note.
8. Final tick delivers the remaining playbook steps for the resumed invoices,
   prints the populated workspace (status counts, workspace items by reason,
   activity count, reply classification mix) and leaves the run at 1× so the
   final state stays stable for review.

### Phase 9: deployment, docs and screenshots

- **Vercel production:** <https://followup-agent-beta.vercel.app/workspace>
  (project `followup-agent`, deployed with `vercel deploy --prod`). The Neon
  database is the one connected through the Vercel integration; migrations
  were applied and the Phase 8 demo left a populated workspace. Production env
  vars: the Neon-integration variables, `DEEPSEEK_API_KEY` (live classification),
  `MAIL_TRANSPORT=smtp` with the `SMTP_*` credentials of an Ethereal test
  account, and `INBOUND_TRANSPORT=sim` (default; Ethereal has no inbound
  mailbox). `CRON_SECRET` is optional and only guards `GET /api/tick`.
  `.vercelignore` keeps `.env*` out of the uploaded source.
- **Mail on the deployment:** outbound uses real SMTP to the Ethereal test
  inbox (every send returns a public preview URL shown in Activity with
  *Show technical details* on; Ethereal allows 200 messages/hour — reset +
  start + full fast-forward is 129). Inbound replies come from the simulator
  (`POST /api/sim/reply` or the CLI), not a real mailbox; to poll a real
  mailbox set `INBOUND_TRANSPORT=imap` and the `IMAP_*` variables and
  redeploy — the code path is identical.
- **`vercel.json`** adds a daily Vercel Cron (`GET /api/tick`, `0 5 * * *`).
  Hobby plans only allow one cron run a day and cron does not hit the second
  precision needed for an accelerated clock; the visit-triggered tick and the
  10-second heartbeat while `/workspace` is open are what keep runs moving.
- **Docs:** [`docs/decisions.md`](docs/decisions.md) covers latest-reply-wins,
  partial payments/TDS, no-date promises, past dates, multi-invoice and
  unmatched matching, auto-replies/OOO, silence, human actions, why no
  LangGraph, and the clock/tick design. [`docs/walkthrough.md`](docs/walkthrough.md)
  holds the deep-dive talking points (pipeline, prompt design, failure
  handling, evaluation, what to improve next).
- **Screenshots** (captured from the live deployment): [Needs attention](docs/screenshots/needs-attention.png),
  [All invoices](docs/screenshots/invoices.png), [Inbound replies](docs/screenshots/inbound.png),
  [Activity](docs/screenshots/activity.png).

### Known limitations

- **No auth / single operator.** The workspace and `/api/admin/*` routes are
  open and the operator name is free text; this is deliberate for a demo that
  reviewers can drive. Production needs SSO, roles and per-user assignment.
- **Inbound on the deployment is the simulator.** Outbound mail is real SMTP
  to an Ethereal test account (preview links, no real recipients); Ethereal
  does not accept inbound replies, so IMAP polling (`INBOUND_TRANSPORT=imap`)
  is implemented and covered by the injectable-fetcher integration test and
  the shared ingest pipeline, but no live IMAP mailbox was available to test
  against. The SMTP adapter is exercised by the unit suite with real Nodemailer
  delivery against an in-process local SMTP sink.
- **Payment verification is manual.** "Says paid" is never auto-confirmed; a
  human confirms it. There is no bank/UTR reconciliation feed.
- **Email parsing scope.** Forwards, deep quoted threads, attachments and
  non-English replies are handled only as far as the sample replies require
  (thread headers, invoice numbers, sender, simple quoted text). A reply that
  mentions an old invoice number in quoted history can inherit that match.
- **Dates are resolved for the sample phrases.** The deterministic resolver
  covers the English/Hinglish phrases in the sample set; unknown phrases fall
  back to no date (chase-for-date), not a guess.
- **Scale.** A tick is one transaction over all due invoices: fine for 43 (or
  a few hundred) invoices, not for tens of thousands. The Vercel Hobby cron
  is daily only and serverless function duration caps how many SMTP sends one
  tick can do.
- **Hobby plan:** the deployed project stays within Vercel Hobby limits (one
  cron per day, function duration limits); the 10-second heartbeat is the
  primary tick driver.

### How seed replaces placeholder emails

Seed never stores or sends to `example.com` / `example.org` / `example.net`; any mapping that uses them is rejected. Resolution per customer, in order:

1. **`data/inboxes.csv`** — copy `data/inboxes.example.csv` and list `customer,test_email` rows (one distinct address per customer).
2. **`TEST_INBOX`** — set one inbox you control, e.g. `TEST_INBOX=agent@mail.yourdomain.test`; seed derives unique plus-aliases such as `agent+sharma-traders@mail.yourdomain.test`.
3. **Safe fallback** — with neither configured (the default right now), seed writes `test+<customer-slug>@followup.invalid`. `.invalid` is a reserved, non-deliverable TLD, so simulator/demo runs work while it is impossible to accidentally email a placeholder.

Useful commands:

| Command | What it does |
|---|---|
| `npm run db:generate` | Generate a new Drizzle migration from `db/schema.ts` |
| `npm run db:migrate` | Apply pending migrations (`drizzle-kit migrate`) |
| `npm run db:seed` | Reset all app tables and load `data/` fixtures |
| `npm run sim:reply -- --sample 1` | Inject a sample inbound reply through the simulator + classification pipeline |
| `npm run eval -- --dry-run` | Validate all 41 eval fixtures/labels/dates without calling DeepSeek |
| `npm run eval` | Run the live 41-reply DeepSeek benchmark (needs `DEEPSEEK_API_KEY`, hard cap $0.50) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint |
| `npm run build` | Production build |

Seeded rows: **43 invoices / 20 customers**, all `status = new`, `attention_reason = null`, `chase_started_at = null`; **3 playbook steps** from `data/playbook.json` (Reminder day 0, Follow-up day 3, Final notice day 7).

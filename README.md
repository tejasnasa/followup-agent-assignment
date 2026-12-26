# Follow-Up Agent

ProcWing builds AI agents that run supply-chain back-office work. A person steps in only when a decision is needed. This assignment is a small version of one of them: an agent that chases overdue invoices by email.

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

**Phases 0 (scaffold/accounts), 1 (data model + seed) and 2 (virtual clock + scheduler) are complete.** Email transport, reply ingestion/classification and workspace actions/UI arrive in Phases 3–7 of `plan.md`. Outbound messages are currently rendered and stored in the simulated outbox (`email_messages`); nothing leaves the machine.

What is in place:

- Next.js 16 (App Router) + shadcn/ui scaffold, TypeScript, Tailwind.
- Neon Postgres project provisioned through Vercel and linked to the Vercel project `followup-agent` (free plan). `vercel env pull` writes `DATABASE_URL` and `DATABASE_URL_UNPOOLED` into `.env.local`; `.env.example` lists every variable used across the plan.
- `db/schema.ts` + generated SQL migrations in `drizzle/` for all seven tables: `invoices`, `playbook_steps`, `email_messages`, `reply_analysis`, `promise_schedule`, `activity_log`, `runs`. Statuses/reasons/directions are TypeScript constants in `lib/domain.ts`, backed by Postgres `CHECK` constraints; indexes, foreign keys and amount/date checks are in the migrations too. `0001_phase2_scheduler.sql` adds `runs.virtual_offset_seconds`, `invoices.resume_requested_at` and a partial unique index allowing only one active run.
- `data/` holds the read-only fixtures (moved from the repo root): `invoices.csv`, `playbook.json`, `sample_replies.md`, plus `inboxes.example.csv`.
- Seed pipeline (`lib/seed-plan.ts` pure + `scripts/seed.ts` CLI): validates the CSV/JSON, replaces every placeholder email with a test address, and resets + inserts everything in one transaction. Re-running is idempotent.
- Phase 2 scheduler: one virtual clock (`lib/clock.ts`), template rendering with Indian INR grouping (`lib/template.ts`), idempotent serialized tick (`lib/scheduler/tick.ts`), admin run controls (`lib/scheduler/run.ts`), API routes (`/api/tick`, `/api/admin/*`) and a readiness/control page at `/` with a 10s heartbeat while a run is active.
- Tests: 34 unit tests (seed plan, virtual clock, templates) and 7 destructive Postgres integration tests (2 seed + 5 scheduler; skipped unless `TEST_DATABASE_URL` is set).
- Dependencies for later phases are already installed: `pg` + Drizzle, `openai`, `nodemailer`, `imapflow`, `zod`, `vitest`, `tsx`.

### Run it locally

Requires Node 24+ and npm.

```bash
npm install
# Either pull the Neon env vars (needs `vercel link --project followup-agent` once):
vercel env pull .env.local
# ...or copy .env.example to .env.local and fill DATABASE_URL / DATABASE_URL_UNPOOLED.

npm run db:migrate   # apply drizzle/ migrations (uses DATABASE_URL_UNPOOLED)
npm run db:seed      # reset + load 43 invoices / 20 customers / 3 playbook steps
npm run dev          # scheduler control page at http://localhost:3000
npm test             # unit tests; DB integration tests are skipped by default
```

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
- any visit to `/` (`after()` fires a tick after the response),
- the 10-second heartbeat while the page is open,
- the **Tick now**, **Fast-forward** and **Start run** buttons,
- and can be called by cron on deploy (Phase 9).

Each pass handles all due work in one transaction:
1. **Send due steps** for `chasing` invoices with `attention_reason = null`: sends the first unsent playbook step once its virtual due time is reached, and catches up every overdue step if the clock was fast-forwarded. Emails are rendered from `playbook.json` (`{contact_name}`, `{invoice_no}`, `{amount_inr}` with Indian grouping like `4,49,460`, `{due_date}` as `30 Nov 2026 (2026-11-30)`) and written to the simulated outbox with deterministic Message-IDs (`<inv-101.step-1@followup.agent>`, retries `.r2`) and `In-Reply-To` / `References` headers threading each invoice's mail. Every send is logged as `email_sent`.
2. **Promise check**: active `promise_schedule` rows with `alert_at <= virtualNow` on a `promised` invoice with no attention are handed over with `attention_reason = promise_date_passed` (invoice status stays `promised`) and the schedule becomes `alerted`; logged as `promise_date_passed`.
3. **Silence check**: when the final playbook step (day 7) was sent, a **24h virtual grace** has elapsed with no actionable reply, and the invoice is still `chasing` with no attention and no pending resume → `attention_reason = no_reply` (status stays `chasing`), logged as `handed_over`.
4. **Resume support** (`invoices.resume_requested_at`, set by the workspace actions in Phase 6): if unsent steps remain, the next unsent step is sent immediately regardless of day; if every step was already sent, a fresh final notice is sent **24h after resume** (`.r2` Message-ID threaded onto the existing thread) and the silence grace restarts from that new notice. While a resume is pending, an old final notice cannot re-flag `no_reply`.

Idempotency comes from the single-transaction pass + advisory lock + deterministic Message-IDs; restarting the server or ticking twice at the same virtual instant never double-sends.

**Admin controls** are on `/` and exposed as JSON `POST` routes:

| Route | Body | Effect |
|---|---|---|
| `POST /api/admin/start` | optional `{ "timeScale": 2880 }` | Idempotent: returns the active run if one exists. Otherwise creates a run (using `TIME_SCALE` if omitted) and moves all `new` invoices to `chasing` with `chase_started_at = virtual start`; logs `run_started` + 43 `status_changed`. Does **not** tick by itself. |
| `POST /api/admin/reset` | none | Marks active runs `reset`, truncates `email_messages` / `reply_analysis` / `promise_schedule` / `activity_log` (restart identity), and returns all invoices to `new` with chase/attention fields cleared. Keeps invoices, customers and playbook. |
| `POST /api/admin/speed` | `{ "timeScale": 2880 }` (must be > 0) | Changes speed while holding `virtualNow` constant; logs `human_action`. |
| `POST /api/admin/fast-forward` | exactly one of `{ "to": "<ISO timestamp>" }` or `{ "seconds": <virtual seconds> }` | Jumps the virtual clock forward; target must be after current virtual time; logs `human_action`. Tick separately (the buttons do both). |
| `POST /api/tick` | none | Runs one scheduler pass. |

Each `/api/admin/*` and tick takes the same advisory lock, so admin actions cannot race a tick. Invalid inputs return `400` with `{ ok: false, error: { code, message } }`; missing active run returns `409`.

**Demo at default 2880×** (1 virtual day = 30 real seconds): click **Start run** (or `POST /api/admin/start` then `/api/tick`) → day-0 reminders go out immediately; click **+3d** → day-3 follow-ups; **+4d** → day-7 final notices; **+1d** → all 43 invoices are handed over as `no_reply` (24h grace elapsed). 129 outbound emails total, in about 4 minutes of real time if you let the 10s heartbeat run untouched, or in seconds with the fast-forward buttons. **Reset run** returns to a clean seeded state.

At this phase "send" means writing to the `email_messages` simulated outbox and logging activity. Real SMTP delivery/retry, IMAP reply ingestion, classification, workspace actions/views and Vercel cron deployment remain for Phases 3–9.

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
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint |
| `npm run build` | Production build |

Seeded rows: **43 invoices / 20 customers**, all `status = new`, `attention_reason = null`, `chase_started_at = null`; **3 playbook steps** from `data/playbook.json` (Reminder day 0, Follow-up day 3, Final notice day 7).

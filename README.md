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

**Phase 0 (scaffold/accounts) and Phase 1 (data model + seed) are complete.** The clock/tick scheduler, email transport, reply ingestion/classification and workspace UI are not built yet — they arrive in Phases 2–7 of `plan.md`. The home page is currently a small readiness check that reads the seeded database.

What is in place:

- Next.js 16 (App Router) + shadcn/ui scaffold, TypeScript, Tailwind.
- Neon Postgres project provisioned through Vercel and linked to the Vercel project `followup-agent` (free plan). `vercel env pull` writes `DATABASE_URL` and `DATABASE_URL_UNPOOLED` into `.env.local`; `.env.example` lists every variable used across the plan.
- `db/schema.ts` + generated SQL migration in `drizzle/` for all seven tables: `invoices`, `playbook_steps`, `email_messages`, `reply_analysis`, `promise_schedule`, `activity_log`, `runs`. Statuses/reasons/directions are TypeScript constants in `lib/domain.ts`, backed by Postgres `CHECK` constraints; indexes, foreign keys and amount/date checks are in the migration too.
- `data/` holds the read-only fixtures (moved from the repo root): `invoices.csv`, `playbook.json`, `sample_replies.md`, plus `inboxes.example.csv`.
- Seed pipeline (`lib/seed-plan.ts` pure + `scripts/seed.ts` CLI): validates the CSV/JSON, replaces every placeholder email with a test address, and resets + inserts everything in one transaction. Re-running is idempotent.
- Tests: 19 unit tests for fixtures/validation/email mapping and 2 destructive Postgres integration tests (skipped unless `TEST_DATABASE_URL` is set).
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
npm run dev          # readiness page at http://localhost:3000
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

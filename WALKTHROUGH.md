# Follow-Up Agent — Walkthrough

An AI agent that chases overdue invoices on a day 0 / 3 / 7 playbook, reads customer
replies, acts on each one (promise, dispute, says paid, or other), and hands every
exception to a small human workspace. Built with Next.js, Neon Postgres, Drizzle and
DeepSeek flash; every email, reply, decision and handover is logged with a reason.

- **Live workspace:** https://followup-agent-beta.vercel.app/workspace
- **Code:** https://github.com/tejasnasa/followup-agent-assignment
- **Deeper reading:** [`docs/decisions.md`](docs/decisions.md) · [`docs/walkthrough.md`](docs/walkthrough.md)

The live workspace is already populated by a scripted run of all 41 sample replies
(day 0 → day 3 → day 7 → handovers → human actions). Numbers drift a little as the
virtual clock keeps running.

## Setup before the call

- Open the live URL in one tab and the repo in another. No build or login needed.
- Optional local run (Node 24+, same Neon DB — **Reset/seed locally also wipes the live data**):

```bash
npm install
vercel env pull .env.local     # DATABASE_URL(_UNPOOLED), DEEPSEEK_API_KEY
npm run db:migrate             # only if the schema is not applied yet
npm run db:seed                # wipes + loads 43 invoices / 3 playbook steps (optional)
npm run demo                   # optional: full scripted run from clean DB (~6 min, live DeepSeek calls)
npm run dev                    # http://localhost:3000/workspace
```

- On the deployment: outbound mail uses real SMTP to an **Ethereal test account** (no
  real recipients), inbound replies use the **simulator** (Ethereal has no inbox).
  Both switches (`MAIL_TRANSPORT=smtp`, `INBOUND_TRANSPORT=imap`) are env-only.

## The 10-minute route

| Time | Show | Say |
|---|---|---|
| 1 min | This page + the state machine below | "Code decides *when* to email and *what* is allowed; the model only reads free-text replies. The workspace is where a person steps in." |
| 2 min | **Needs attention** tab | "One card per handover: customer, amount, why it's here, the customer's exact words and the agent's one-line summary. Actions depend on the reason — says paid has confirm / not received; dispute has resolved / close; promise date passed and no reply have resume / close with note." |
| 1 min | **All invoices** tab | "Every invoice with status, next scheduled follow-up and due time, current promise and last activity. Statuses: chasing, promised, disputed, waiting for confirmation, paid, closed." |
| 1 min | **Inbound replies** tab | "Every reply with how it was matched, what the classifier read, and the linked invoices. Unmatched, unclear and needs-review replies stay here for a human — nothing is silently dropped." |
| 1 min | **Activity** tab | "Audit trail: actor, event, invoice, reason. *Show technical details* (in Demo controls) reveals raw event codes, confidence, timestamps and match basis." |
| 2 min | **Demo controls** → Reset run → Start run → fast-forward | "This is the operator/simulation surface, tucked out of the way. Reset puts invoices back to new; Start run starts the virtual clock and sends the day-0 reminders; +3d / +4d / +1d send follow-ups, final notices and the silence handover." |
| 2 min | Live reply (curl below) | "Let me send a reply as if it came from Patel Packaging for INV-105." Show the JSON response, then refresh the workspace: the card appears under **Needs attention** as *Says paid*, with the UTR in the summary. Click **Payment not received — resume chasing** to show the human side. |

What to point at along the way (all already in the populated workspace):

- **INV-103 (Kaveri Steel Works):** sample #4 "Already paid, please check your account"
  supersedes the #3 damage dispute → `waiting_confirmation / says_paid`. Latest reply
  wins; both replies stay in history and in the inbound view.
- **INV-137 (Eastern Jute Mills):** only reply is the auto-reply #35. It is treated as
  `other`, so chasing continued through day 3 and day 7, then the invoice landed in
  the workspace as `no_reply`. Same for INV-108 (out-of-office #10).
- **INV-138 (Eastern Jute Mills) / INV-102 (Sharma Traders):** the promise card in the
  *promise_date_passed* lane. #36 promised 24 Dec (already past → immediate handover);
  #2 promised with no date (→ chase-for-date check 3 days later). INV-117 (#17 "Will be
  paid on 31st") followed the same path: promised → date passed → handed over, then a
  human resumed it, the remaining steps went out, and after 24h silence it came back
  as `no_reply` — its whole story is in Activity.
- **INV-103:** also shows the human side of "says paid": confirm payment received, or
  mark payment not received so chasing resumes.
- **INV-104 (Patel Packaging):** #5 says paid with a UTR; confirmed by a human → `paid`.
- **INV-116 (Vardhman):** #16 dispute closed by a human with a note → `closed`.
- **INV-137 resume:** after a human resumed chasing, a fresh final notice went out
  24h later with a new `.r2` Message-ID in the same thread (visible in Activity; the
  invoice is back as `no_reply` after another 24h of silence).

### Live reply command

```bash
$body = @{
    from      = "Patel Packaging <halle.watsica63+patel-packaging@ethereal.email>"
    subject   = "Re: Payment reminder: INV-105"
    body      = "Payment done today via NEFT. UTR: HDFCN52026122800123. Please check."
    inReplyTo = "<inv-105.step-1@followup.agent>"
    references = "<inv-105.step-1@followup.agent>"
    messageId = "<demo-inv-105-001@inbound.followup.test>"
} | ConvertTo-Json

Invoke-RestMethod `
    -Uri "https://followup-agent-beta.vercel.app/api/sim/reply" `
    -Method POST `
    -ContentType "application/json" `
    -Body $body
```

If the live call is slow or the network is bad: run `npm run sim:reply -- --sample 5`
locally (same DB), or just walk through the already-classified reply cards. Use a new
`messageId` for each repeat — the same one is de-duplicated.

### Other commands worth showing

```bash
npm run demo -- --reset             # back to a clean seeded state
npm run eval -- --dry-run           # validate all 41 eval fixtures, no API calls
npm run eval                        # live 41-reply DeepSeek benchmark, hard cap $0.50
npm test                            # 145 unit tests (DB integration tests need TEST_DATABASE_URL)
```

Live eval result: **41/41** classification, **41/41** target invoices, **41/41**
dates / amounts / signals, one call per reply, estimated cost **~$0.0055**.

## How it fits together

```mermaid
flowchart LR
  CSV[invoices.csv + playbook.json] --> SEED[seed] --> INV[(invoices)]
  WS["/workspace"] -->|visit, heartbeat, buttons| TICK["/api/tick<br/>advisory-locked pass"]
  TICK -->|"due steps (day 0/3/7)"| MAIL[(email_messages)]
  TICK -->|MAIL_TRANSPORT=smtp| SMTP[SMTP / Ethereal]
  TICK -->|INBOUND_TRANSPORT=imap| IMAP[IMAP mailbox]
  IMAP --> INGEST[ingest + match]
  SIM["POST /api/sim/reply<br/>or sim:reply CLI"] --> INGEST
  INGEST -->|"thread → INV no → sender"| MATCH[(reply_matches)]
  MATCH --> CLS["DeepSeek JSON + Zod<br/>deterministic IST dates"]
  CLS --> OUT[applyOutcome<br/>pure state transition]
  OUT --> INV
  OUT --> PS[(promise_schedule)]
  TICK --> ACT[(activity_log)]
  OUT --> ACT
  WS -->|"human actions"| ACT
```

**A tick** runs after any `/workspace` visit (`after()`), every 10s while the page is
open, from the UI buttons, and from the `vercel.json` cron (daily on Hobby). It is one
transaction behind `pg_try_advisory_xact_lock`; a concurrent tick returns `busy`. Virtual
time is `startedAtReal + offset + (realNow − startedAtReal) × timeScale` (4320× = one
virtual day in 20s); fast-forward only adds to the offset, so the clock never rewinds.
Message-IDs are deterministic per `(invoice, step, attempt)`, so retries and restarts
never double-send.

## State machine

```mermaid
flowchart TD
    NEW["NEW"] --> CHASING["CHASING"]
    CHASING -->|"promise to pay"| PROMISED["PROMISED"]
    CHASING -->|"says paid"| WS_PAID
    PROMISED -->|"says paid"| WS_PAID
    CHASING -->|"dispute"| WS_DISPUTE
    PROMISED -->|"dispute"| WS_DISPUTE
    PROMISED -->|"promise date passes, not paid"| WS_PROMISE
    CHASING -->|"final notice + 24h, no reply"| WS_NOREPLY
    CHASING -->|"anything else (continue playbook)"| CHASING

    subgraph WS["IN WORKSPACE (needs attention)"]
        WS_PAID["says_paid<br/>waiting_confirmation"]
        WS_DISPUTE["dispute<br/>disputed"]
        WS_PROMISE["promise_date_passed<br/>promised"]
        WS_NOREPLY["no_reply<br/>chasing"]
    end

    WS_PAID -->|"confirm payment"| PAID["PAID (terminal)"]
    WS_PAID -->|"not received"| CHASING
    WS_DISPUTE -->|"resolved"| CHASING
    WS_DISPUTE -->|"close with note"| CLOSED["CLOSED (terminal)"]
    WS_PROMISE -->|"resume"| CHASING
    WS_PROMISE -->|"close with note"| CLOSED
    WS_NOREPLY -->|"resume"| CHASING
    WS_NOREPLY -->|"close with note"| CLOSED
```

**Resume** sends the next unsent playbook step on the next tick. If all three steps
were already sent, a fresh final notice goes out 24h after the resume and the silence
grace restarts. `paid` and `closed` are terminal; late replies are still logged and
classified but never reopen them.

## Reading a reply

```mermaid
flowchart LR
  IN[Inbound RFC822 or JSON] --> DEDUPE{Message-ID /<br/>source+UID seen?}
  DEDUPE -->|yes| DUP[duplicate, no writes]
  DEDUPE -->|no| MATCH["match:<br/>1 thread headers<br/>2 INV number + same customer<br/>3 sender open invoices"]
  MATCH -->|none| UNM[unmatched → Inbound replies tab]
  MATCH -->|invoices| CLS["DeepSeek flash JSON mode<br/>Zod-validated<br/>retry once on low confidence"]
  CLS -->|fails twice| REV["other + needs_review<br/>(visible, no irreversible action)"]
  CLS --> OUT["applyOutcome:<br/>promise / dispute / paid / other"]
  OUT --> LOG["activity_log + reply_analysis"]
```

- The model returns intent, amounts, signals and the **raw date phrase** (`kal tak`,
  `this Friday`, `month end`, `15 more days`). Code resolves it in IST relative to
  receipt time, stores raw + resolved + approximate + past flags.
- **"Other" keeps chasing** — including auto-replies and out-of-office messages.
- **Partial payments are never assumed**: TDS/partial claims stay in the reply record
  and the invoice goes to a human; unallocated multi-invoice payments (#32) are not
  split across invoices.

## Tricky cases (and what the agent does)

| Case | Sample | Decision |
|---|---|---|
| Dispute then "already paid" | #3 → #4, INV-103 | Latest reply wins; ends `says_paid`, history kept |
| Auto-reply / out-of-office | #35, #10 | `other`; playbook continues to day 7, then `no_reply` |
| Promised date already past | #36, INV-138 | Immediate `promise_date_passed` handover |
| Promise with no date | #2, #26 | `promised` + one chase-for-date check at receipt + 3 days |
| Partial promise / TDS claim | #8, #19, #21, #41 | Amount recorded on the claim; never auto-confirmed |
| Multi-invoice reply | #11, #32 | One inbound row, one `reply_matches` row per invoice |
| Unknown sender, known thread | #15, INV-115 | Matched via thread; customer contact email unchanged |
| Unmatched / low confidence | any | Kept and filterable in Inbound replies; human decides |
| "Stop emailing" / unsubscribe | #22, #40 | `other` (playbook continues), flagged in reply text for the human |

## Likely questions — short answers

**Why no LangGraph?** The workflow is a small explicit state machine; deterministic
code handles timing, matching, state changes and permissions. The only open-ended task
is reading a free-text reply — one JSON-mode call with a strict schema. State lives in
Postgres, so it survives restarts and serverless instances.

**How do you stop double-sends?** Advisory-locked single-transaction tick, deterministic
Message-IDs per `(invoice, step, attempt)`, and steps only marked sent after a successful
adapter send.

**How does a 7-day cycle run in minutes without a cron?** Virtual clock + accelerated
speed. Ticks fire on page visits, a 10s heartbeat while the workspace is open, the demo
buttons, and a daily cron as a backstop. No always-on worker.

**Why trust the classifier?** JSON mode + Zod schema, `temperature: 0`, retry once on
schema failure or confidence < 0.6, then safe fallback (`other` + needs review, shown
in the UI). Dates are computed in code, not by the model. Evaluation on all 41 replies
is 41/41 at ~$0.0055.

**What happens with real email?** `MAIL_TRANSPORT=smtp` sends through Nodemailer with
explicit `Message-ID` / `In-Reply-To` / `References`, retries transient 4xx/network
errors with backoff, and leaves failed steps unsent for the next tick.
`INBOUND_TRANSPORT=imap` polls unseen mail with `imapflow`, stores the raw source + UID
and dedupes on redelivery.

**What is deliberately not done?** Auth / multi-user roles, automatic bank/UTR payment
reconciliation, hard email parsing (forwards, attachments, other languages), live IMAP
testing, and per-invoice queueing for very large volumes. Each is a design choice or a
known next step (see `docs/decisions.md` and `docs/walkthrough.md`).

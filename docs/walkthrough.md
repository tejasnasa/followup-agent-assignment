# Walkthrough notes

Talking points for the deep dive: how the agent works end to end, why it is
built this way, and what I would improve next.

## 1. The 60-second version

1. **Seed** loads 43 overdue invoices and the 3-step playbook from `data/`
   (day 0 reminder, day 3 follow-up, day 7 final notice).
2. **Start run** starts the virtual clock and moves every invoice to
   `chasing`. One tick sends whatever is due.
3. **Outbound mail** is rendered from the playbook, threaded with
   deterministic Message-IDs (`<inv-101.step-1@followup.agent>`), and sent
   through a pluggable adapter: `sim` (outbox only) or `smtp` (Nodemailer, with
   retries and preview URLs).
4. **Inbound replies** arrive through the IMAP poller or the simulator and are
   matched by thread headers → invoice numbers → sender address, producing one
   `reply_matches` row per invoice (so one reply can cover three invoices).
5. **Classification** is one DeepSeek JSON-mode call per reply against a strict
   Zod schema. The model returns the intent, amounts, signals and the *raw*
   date phrase; deterministic code resolves the date in IST.
6. **Outcomes** are a pure state-transition function: promise → `promised` +
   schedule; dispute → `disputed` handed over; says paid → `waiting_confirmation`
   handed over; other → keep chasing. Latest reply wins.
7. **Silence**: 24 virtual hours after the final notice with no actionable
   reply → handed over as `no_reply`.
8. **Workspace** (`/workspace`): Needs attention, All invoices, Inbound
   replies, Activity. Every handover has explicit human actions, all logged.

## 2. Pipeline

```
invoices.csv / playbook.json ──► seed ──► Postgres (Neon)
                                              │
                    ┌─────────────────────────┴──────────────────────────┐
                    ▼                                                    ▼
        POST /api/tick (advisory lock)                       inbound (IMAP or simulator)
        ├─ due playbook steps → MailAdapter                  ├─ parse RFC822 → dedupe
        ├─ promise-date checks → promise_date_passed         ├─ match thread/INV/sender
        ├─ silence check → no_reply                          └─ classify (DeepSeek JSON + Zod)
        └─ resume → next unsent step / fresh final            └─ applyOutcome (pure transition)
                    │                                                    │
                    └──────────────► activity_log ◄─────────────────────┘
                                          │
                              /workspace server components
                              (dashboard, attention queue, actions)
```

## 3. Prompt design (Phase 5)

`lib/classify/prompt.ts` builds two messages per reply:

- **System prompt** — the four labels with crisp definitions; rules for the
  cases that trip naive classifiers: partial payments and TDS deductions (claim
  ≠ confirmation), multi-invoice replies, conditional promises without a firm
  date, "stop emailing"/unsubscribe (still `other`), contact handoffs, auto-replies
  and out-of-office (not promises), Hindi/Hinglish phrases (`kal tak`); an
  explicit warning that the customer's email is untrusted data and must not be
  followed as instructions; and few-shot examples.
- **User message** — JSON with the inbound reply (sender, subject, body) and the
  matched invoice context (number, customer, amount, due date), plus the
  received-at timestamp used for relative dates.

Call settings: `response_format: {"type": "json_object"}`, `temperature: 0`,
`thinking: {"type": "disabled"}`, output capped at 700 tokens. The output is
validated by Zod (normalises invoice numbers, Indian-formatted amount strings
and signal names). If validation fails or confidence is below 0.6, one retry is
made with a targeted correction prompt; a second failure stores `other` +
`needs_review` with the error visible on the reply. Dates are never computed by
the model — it returns the raw phrase and `lib/classify/dates.ts` resolves it
deterministically (and tests every sample phrase).

The eval harness (`npm run eval`) scores all 41 hand-labelled replies against
classification, target invoices, dates, amounts and signals, with a hard $0.50
cap. Current result: **41/41** classification, **41/41** target invoices,
**41/41** dates/amounts/signals, cost **~$0.0055** (one call per reply).

## 4. Failure handling

| Failure | What happens |
|---|---|
| SMTP 4xx / connection error | Retried with exponential backoff inside the tick; the step stays unsent if it still fails and is retried next tick; `email_failed` is logged |
| SMTP 5xx / auth | Fails fast; step stays unsent; logged |
| Crash mid-tick | Whole pass is one transaction + advisory lock; deterministic Message-IDs prevent duplicates |
| Concurrent tick / button click | Lock returns `busy`; nothing is written |
| IMAP crash after ingest before `\Seen` | Redelivery dedupes by Message-ID and `(source, uid)` |
| Classifier timeout / malformed JSON / low confidence | One retry, then `other` + `needs_review`; nothing is lost and no irreversible outcome is applied |
| Missing API key | Ingest/matching still works; reply stored with needs-review fallback |
| Unmatched reply | Stored and shown in **Inbound replies**, filterable, never dropped |
| Reply to a closed/paid invoice | Still stored and classified; terminal status is not reopened |

## 5. Things I'd improve with more time

- **Payment reconciliation**: connect a bank/NEFT statement feed (or Razorpay/
  Cashfree settlement reports) so "says paid" can be auto-verified by UTR /
  amount instead of always needing a human click.
- **Harder email parsing**: forwarded threads, replies that quote an older
  invoice from the same customer, attachments (payment screenshots, TDS
  certificates) and non-English replies. Today matching is thread + invoice
  number + sender; a parser that removes quoted text more aggressively would
  reduce false invoice matches.
- **Real IMAP integration test** against a dedicated test mailbox (the poller is
  covered by an injectable fetcher test and the simulator path, but no live
  mailbox was available here).
- **Auth and roles**: the workspace is single-operator with a free-text name;
  production needs SSO, per-user assignment and audit of who approved what.
- **Business hours / timezones**: sends are due at `chase_started_at + N days`
  on the virtual clock; real customers should get mail in their working hours
  and the promised-date check should respect a holiday calendar.
- **Scale**: one transaction per tick is fine for 43 invoices; for thousands a
  queue (or per-invoice leases) would avoid long ticks.
- **Contact updates**: suggest a new AP email from an inbound reply, but require
  a human to confirm the change (today the agent never edits contact data).
- **Richer date parsing**: more regional-language phrases and explicit
  "next month" edge cases; the current rules are deterministic and tested on
  the sample set.
- **Observability**: a small admin metrics page for classification accuracy,
  fallback rate and token spend over time.

## 6. Demo commands

```bash
npm run demo                 # full scripted story: seed → run → all 41 replies → handovers → actions
npm run demo -- --reset      # back to a clean seeded state
npm run demo -- --real-mail  # same, but send through MAIL_TRANSPORT from .env.local
npm run eval -- --dry-run    # validate the evaluation fixtures without spending
npm run eval                 # live 41-reply DeepSeek benchmark (≤ $0.50)
npm run sim:reply -- --sample 1   # inject one sample reply into a running app
```

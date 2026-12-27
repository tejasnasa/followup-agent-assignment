# Design decisions and edge cases

Short notes on the choices that matter when you walk through the system. Every
rule below is enforced in code and covered by the tests listed in the README.

## Latest reply wins, but every reply is kept

A customer can change their story: sample #3 disputes INV-103 (damaged coils)
and sample #4 says the same invoice is already paid. Both inbound messages,
both classifications and both activity entries are stored. The newer actionable
reply supersedes the older one — the invoice moves to `waiting_confirmation`
with `attention_reason = says_paid`, the earlier disputed handover is replaced,
and the workspace always renders the *latest* matched reply (the customer's
original text plus the agent's one-line summary). Superseding also marks any
previous active promise schedule as `met`.

Why: AR staff care about what the customer said most recently, but the audit
trail must still show the earlier dispute in case finance needs it. "Latest
wins" is implemented in `lib/outcomes/apply-outcome.ts` and resolved again at
read time in `lib/workspace/queries.ts`.

## Partial payments, TDS and unallocated amounts

Customers often claim a partial payment, or say they paid less because of TDS:

- **partial promise** (#8 "Rs 20,000 this Friday and the rest by mid-January",
  #21, #41): the raw amount is kept in `promised_amount_inr`; the invoice is
  `promised` and stops chasing until the promised date.
- **partial paid claim** (#19 "deducted TDS of 2% and paid Rs 40,670"): stored
  as `classification = paid`, `paid_claimed_amount_inr = 40670`. The invoice
  goes to the workspace as `says_paid`; no one marks it paid automatically.
  The operator confirms or marks payment not received.
- **unallocated multi-invoice payment** (#32 "Rs 1,67,610 released for
  INV-132/133/134, rest end of January"): the promise is recorded on all three
  invoices, but the amount is **not** split across them. Inventing an
  allocation would be guessing; the human sees the original text in the
  workspace.

## Promises without a date

A promise with no date (#2, #26) still counts as a promise: chasing stops and
the invoice is `promised`. Because there is nothing to check against, the
scheduler creates a single "chase for the date" check at **receipt + 3 days**.
If it is still unpaid then, the invoice is handed to the workspace as
`promise_date_passed` — there is no automatic second message and no silent
loop.

## Past promised dates

Dates are extracted as the customer's raw phrase and resolved deterministically
in IST relative to the **received-at** time (`lib/classify/dates.ts`). If the
resolved calendar date is already in the past when the reply arrives (sample
#36 "24th December"), the invoice is handed over immediately as
`promise_date_passed` instead of scheduling a check for a date that already
passed.

The model never computes dates. It returns the raw phrase (`30th December`,
`kal tak`, `next week`, `15 more days`, `month end`, `this Friday`); code maps
it to a calendar date and records the phrase, the resolved date, the
approximate flag (for vague windows) and the past flag. That keeps date
behaviour testable and consistent.

## Matching replies to invoices

Priority order (`lib/inbound/match.ts`):

1. **Thread headers** — `In-Reply-To` / `References` Message-IDs looked up
   against stored outbound `email_messages.message_id`.
2. **Invoice numbers** — `INV-\d+` in the subject/body, but only if the invoice
   exists *and* belongs to the sender's customer. Foreign or unknown invoice
   numbers are not trusted; an unknown sender may only rely on a number that
   appears in a `Re:`/`Fwd:` subject or quoted thread text.
3. **Sender address** — one open invoice links directly; several open invoices
   become `needs_classifier` candidates for the classifier to resolve; none is
   unmatched.
4. **Unmatched** — stored with no link and shown in the workspace's **Inbound
   replies** view for a human.

Multi-invoice replies (#11 for INV-109/110/111, #32 for INV-132/133/134) link
all invoices through one inbound row plus one `reply_matches` row per invoice.

## Unknown senders never change customer records

Sample #15 comes from a new AP address. It matches INV-115 through the thread
and is logged with `senderKnown: false`, but ingestion never edits
`invoices.contact_email`. A new contact address is a human decision.

## Unmatched, unclassified and low-confidence replies

No reply is silently dropped or guessed at:

- **unmatched**: visible in **Inbound replies**, filterable, counted in the
  header;
- **needs_classifier**: open invoices from one sender are stored as candidates
  until the classifier confidently picks the target(s);
- **needs_review**: low confidence, schema failure or a missing/failing model
  falls back to `other` + `needs_review` after one retry, with the error shown
  on the reply. The playbook continues as it would for "other", so a reply is
  never lost and never triggers an irreversible outcome on a guess.

## "Other" replies, auto-replies and out-of-office

The playbook continues for anything that is not a promise, dispute or payment
claim. Auto-replies (#35) and out-of-office messages (#10) are detected as
non-actionable `other`: they do not stop chasing, and the invoice keeps getting
its day-3 and day-7 follow-ups. If nothing actionable ever arrives it reaches
the workspace through the normal silence path. "Stop emailing" (#22) and
"unsubscribe" (#40) are also classified `other` and flagged in the reply text
for the human; the agent does not decide unilaterally to stop or to keep
sending beyond the playbook.

## Silence

When the final playbook step (day 7) was sent and **24 virtual hours** pass
without an actionable reply, the invoice is handed to the workspace with
`attention_reason = no_reply` (status stays `chasing`). The 24h grace gives a
customer who replies on the same day a chance to land before the handover.

## What a human can do in the workspace

| Reason in workspace | Actions | Result |
|---|---|---|
| `says_paid` | Confirm payment received | status `paid`, terminal |
| | Payment not received | back to `chasing`, resume requested |
| `dispute` | Dispute resolved | back to `chasing`, resume requested |
| | Close dispute (note required) | status `closed`, note stored |
| `promise_date_passed` | Resume chasing | back to `chasing`, resume requested |
| | Close (note required) | status `closed`, note stored |
| `no_reply` | Resume chasing | back to `chasing`, resume requested |
| | Close (note required) | status `closed`, note stored |

A resume does not wait for the old schedule: if playbook steps remain unsent,
the next one goes out on the next tick; if all three were already sent, a fresh
final notice (`.r2` Message-ID, same thread) goes out 24h after the resume and
the silence grace restarts. Human-confirmed `paid` and `closed` invoices are
terminal — late replies are still ingested and classified for the record, but
never silently reopen them.

Every action is one transaction (serialized with ticks by the same advisory
lock) and writes one `human_action` entry with the operator's name and note.

## Why not LangGraph (or an agent framework)

The workflow is a small, explicit state machine (see the Mermaid diagram in
`README.md`): deterministic code decides *when* a step is due, *what* happened
to an invoice and *which* action is allowed; the only open-ended part is
reading a free-text reply. That is one JSON-mode model call with a strict Zod
schema and a deterministic date resolver. An orchestration framework would add
a dependency and a second source of truth for state without removing any of
the hard parts (idempotency, matching, handovers). The state lives in Postgres
so it survives restarts and serverless instances.

## Clock, ticks and serverless

- One virtual clock: `virtualNow = startedAtReal + offset + (realNow − startedAtReal) × timeScale`.
  A speed change keeps `virtualNow` continuous; fast-forward only adds to the
  offset, so the clock never moves backwards.
- Every pass is idempotent and serialized with `pg_try_advisory_xact_lock`;
  concurrent ticks return `status: "busy"` and write nothing. Message-IDs are
  deterministic per `(invoice, step, attempt)`, so a crash or retry cannot
  double-send.
- There is no always-on worker. A tick runs after any `/workspace` visit, on a
  10-second browser heartbeat while a run is active, from the Demo controls
  buttons, and from the `vercel.json` cron (daily on Hobby, used as a backstop;
  the visit/heartbeat ticks are what make the demo responsive).
- With `MAIL_TRANSPORT=smtp` the same tick sends real mail; with the default
  `sim` it only writes the simulated outbox. The same switch exists for inbound
  (`INBOUND_TRANSPORT=imap` polls unseen mail; `sim` uses the simulator
  endpoint/CLI). The deployed demo sends outbound mail over real SMTP to an
  Ethereal test account (preview links only, no real recipients) and takes
  inbound replies from the simulator.

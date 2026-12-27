import { describe, expect, it } from "vitest";

import { DAY_MS, HOUR_MS } from "../lib/clock";
import type { InvoiceStatus } from "../lib/domain";
import {
  DAY_MS_PROMISE_CHASE_FOR_DATE,
  applyOutcome,
  extractPaymentReference,
  promisedDateAlertAt,
  type OutcomeAnalysis,
  type OutcomeInvoice,
  type OutcomeReply,
} from "../lib/outcomes";

const RECEIVED_AT = new Date("2026-12-25T03:30:00.000Z"); // 25 Dec 2026 09:00 IST

function invoice(overrides: Partial<OutcomeInvoice> = {}): OutcomeInvoice {
  return {
    id: 1,
    invoiceNo: "INV-101",
    customerName: "Sharma Traders",
    amountInr: 75090,
    status: "chasing",
    attentionReason: null,
    chaseStartedAt: new Date(RECEIVED_AT.getTime() - DAY_MS),
    attachedAt: null,
    resumeRequestedAt: null,
    closedNote: null,
    ...overrides,
  };
}

function analysis(overrides: Partial<OutcomeAnalysis> = {}): OutcomeAnalysis {
  return {
    replyId: 501,
    classification: "promise_to_pay",
    confidence: 0.94,
    promisedDateRaw: "30th December",
    promisedDate: "2026-12-30",
    promisedDateApproximate: false,
    promisedDatePast: false,
    promisedAmountInr: null,
    paidClaimAmountInr: null,
    reasonText: "Will release payment by 30th December.",
    secondarySignals: [],
    quotedEvidence: "we will release the payment by 30th December",
    needsReview: false,
    targetInvoices: ["INV-101"],
    ...overrides,
  };
}

function reply(overrides: Partial<OutcomeReply> = {}): OutcomeReply {
  return {
    id: 501,
    receivedAt: RECEIVED_AT,
    body: "We will release payment by 30th December.",
    subject: "Re: Payment reminder: INV-101",
    fromAddr: "agent+sharma-traders@verify.test",
    ...overrides,
  };
}

describe("promisedDateAlertAt", () => {
  it("resolves 09:00 IST as 03:30 UTC on the promised date", () => {
    const alertAt = promisedDateAlertAt("2026-12-30");
    expect(alertAt.toISOString()).toBe("2026-12-30T03:30:00.000Z");
  });
});

describe("Phase 6 applyOutcome — pure state transitions", () => {
  it("promise_to_pay: chasing -> promised, defaults amount to invoice total, creates a 09:00 IST schedule and logs status_changed", () => {
    const result = applyOutcome(invoice(), analysis(), reply());
    expect(result).toMatchObject({
      kind: "promise",
      changed: true,
      fromStatus: "chasing",
      toStatus: "promised",
      fromAttentionReason: null,
      toAttentionReason: null,
      deactivateActivePromiseSchedules: true,
    });
    expect(result.patch).toEqual({
      status: "promised",
      attentionReason: null,
      attachedAt: null,
      resumeRequestedAt: null,
    });
    expect(result.newPromiseSchedule).toEqual({
      promisedDate: "2026-12-30",
      promisedAmountInr: 75090,
      alertAt: new Date("2026-12-30T03:30:00.000Z"),
      state: "active",
    });
    expect(result.activities.map((a) => a.eventType)).toEqual(["status_changed"]);
    expect(result.activities[0]).toMatchObject({
      eventType: "status_changed",
      reason: expect.stringContaining("Will release payment by 30th December."),
    });
    expect(result.activities[0].metadataJson).toMatchObject({
      replyId: 501,
      fromStatus: "chasing",
      toStatus: "promised",
      promisedDate: "2026-12-30",
      promisedAmountInr: 75090,
      classification: "promise_to_pay",
    });
  });

  it("promise_to_pay: explicit partial promise amount is stored and does not overwrite the full invoice default", () => {
    const result = applyOutcome(
      invoice({ invoiceNo: "INV-107", amountInr: 111780 }),
      analysis({
        targetInvoices: ["INV-107"],
        promisedDateRaw: "this Friday",
        promisedDate: "2027-01-01",
        promisedAmountInr: 20000,
        paidClaimAmountInr: null,
        secondarySignals: ["partial_payment"],
      }),
      reply(),
    );
    expect(result.newPromiseSchedule).toMatchObject({
      promisedDate: "2027-01-01",
      promisedAmountInr: 20000,
      alertAt: new Date("2027-01-01T03:30:00.000Z"),
      state: "active",
    });
    expect(result.activities[0].metadataJson).toMatchObject({
      promisedAmountInr: 20000,
      secondarySignals: ["partial_payment"],
    });
  });

  it("promise_to_pay: partial payment already claimed keeps the claimed amount and schedules the promised balance", () => {
    const result = applyOutcome(
      invoice({ invoiceNo: "INV-121", amountInr: 400000 }),
      analysis({
        targetInvoices: ["INV-121"],
        promisedDateRaw: "month end",
        promisedDate: "2026-12-31",
        promisedAmountInr: null,
        paidClaimAmountInr: 200000,
        secondarySignals: ["partial_payment"],
        reasonText: "Says Rs 2,00,000 was paid against INV-121; promises the balance by month end.",
      }),
      reply(),
    );
    expect(result.toStatus).toBe("promised");
    expect(result.newPromiseSchedule).toMatchObject({
      promisedDate: "2026-12-31",
      promisedAmountInr: 400000, // full invoice amount when no promised amount given
      state: "active",
    });
    expect(result.activities[0].metadataJson).toMatchObject({
      promisedAmountInr: 400000,
      paidClaimedAmountInr: 200000,
      promisedDate: "2026-12-31",
    });
  });

  it("promise_to_pay with no date: stays promised and schedules one chase-for-date check at +3 days", () => {
    const result = applyOutcome(
      invoice({ invoiceNo: "INV-102" }),
      analysis({
        targetInvoices: ["INV-102"],
        promisedDateRaw: null,
        promisedDate: null,
        reasonText: "Will clear this along with the other one.",
      }),
      reply(),
    );
    expect(result.kind).toBe("promise");
    expect(result.toStatus).toBe("promised");
    expect(result.toAttentionReason).toBeNull();
    expect(result.newPromiseSchedule).toEqual({
      promisedDate: null,
      promisedAmountInr: 75090,
      alertAt: new Date(RECEIVED_AT.getTime() + DAY_MS_PROMISE_CHASE_FOR_DATE),
      state: "active",
    });
    expect(result.activities[0].metadataJson).toMatchObject({ chaseForDate: true });
    expect(result.summary).toContain("no date");
  });

  it("past promised date (#36 24th December): immediately hands over as promise_date_passed and marks schedule alerted", () => {
    const result = applyOutcome(
      invoice({ invoiceNo: "INV-138" }),
      analysis({
        targetInvoices: ["INV-138"],
        promisedDateRaw: "24th December",
        promisedDate: "2026-12-24",
        promisedDatePast: true,
        reasonText: "Promises payment on 24th December.",
      }),
      reply(),
    );
    expect(result.kind).toBe("promise_date_passed");
    expect(result.patch).toEqual({
      status: "promised",
      attentionReason: "promise_date_passed",
      attachedAt: RECEIVED_AT,
      resumeRequestedAt: null,
    });
    expect(result.newPromiseSchedule).toEqual({
      promisedDate: "2026-12-24",
      promisedAmountInr: 75090,
      alertAt: new Date("2026-12-24T03:30:00.000Z"),
      state: "alerted",
    });
    expect(result.activities.map((a) => a.eventType)).toEqual([
      "status_changed",
      "promise_date_passed",
    ]);
    expect(result.activities[1].reason).toContain("2026-12-24");
    expect(result.activities[1].metadataJson).toMatchObject({
      attentionReason: "promise_date_passed",
      immediate: true,
    });
  });

  it("dispute: -> disputed + attention dispute, attaches to workspace, stops chasing and logs status_changed + handed_over", () => {
    const result = applyOutcome(
      invoice({ invoiceNo: "INV-106", resumeRequestedAt: RECEIVED_AT }),
      analysis({
        classification: "dispute",
        confidence: 0.92,
        targetInvoices: ["INV-106"],
        promisedDateRaw: null,
        promisedDate: null,
        reasonText: "Withholds payment due to a rate mismatch against the PO.",
      }),
      reply(),
    );
    expect(result).toMatchObject({
      kind: "dispute",
      toStatus: "disputed",
      toAttentionReason: "dispute",
      deactivateActivePromiseSchedules: true,
    });
    expect(result.patch).toEqual({
      status: "disputed",
      attentionReason: "dispute",
      attachedAt: RECEIVED_AT,
      resumeRequestedAt: null,
    });
    expect(result.activities.map((a) => a.eventType)).toEqual([
      "status_changed",
      "handed_over",
    ]);
    expect(result.activities[1]).toMatchObject({
      eventType: "handed_over",
      reason: "Withholds payment due to a rate mismatch against the PO.",
    });
    expect(result.activities[1].metadataJson).toMatchObject({
      attentionReason: "dispute",
      classification: "dispute",
    });
  });

  it("paid: -> waiting_confirmation + attention says_paid, captures claimed amount and reason", () => {
    const result = applyOutcome(
      invoice({ invoiceNo: "INV-119" }),
      analysis({
        classification: "paid",
        confidence: 0.91,
        targetInvoices: ["INV-119"],
        promisedDateRaw: null,
        promisedDate: null,
        paidClaimAmountInr: 40670,
        reasonText: "TDS of 2% deducted and balance paid.",
        secondarySignals: ["partial_payment", "tds_deduction"],
      }),
      reply(),
    );
    expect(result).toMatchObject({
      kind: "paid",
      toStatus: "waiting_confirmation",
      toAttentionReason: "says_paid",
    });
    expect(result.patch).toEqual({
      status: "waiting_confirmation",
      attentionReason: "says_paid",
      attachedAt: RECEIVED_AT,
      resumeRequestedAt: null,
    });
    expect(result.activities.map((a) => a.eventType)).toEqual([
      "status_changed",
      "handed_over",
    ]);
    expect(result.reason).toContain("TDS of 2% deducted");
    expect(result.reason).toContain("INR 40,670");
    expect(result.activities[1].metadataJson).toMatchObject({
      attentionReason: "says_paid",
      paidClaimedAmountInr: 40670,
      secondarySignals: ["partial_payment", "tds_deduction"],
    });
  });

  it("paid: extracts a UTR / payment reference from the reply into the reason when absent", () => {
    expect(extractPaymentReference("Payment done via NEFT. UTR: HDFCN52026122104471.")).toBe(
      "HDFCN52026122104471",
    );
    expect(extractPaymentReference("Ref no: TXN-998811 paid yesterday")).toBe("TXN-998811");
    expect(extractPaymentReference("Already paid last week.")).toBeNull();

    const result = applyOutcome(
      invoice({ invoiceNo: "INV-104" }),
      analysis({
        classification: "paid",
        targetInvoices: ["INV-104"],
        promisedDateRaw: null,
        promisedDate: null,
        paidClaimAmountInr: null,
        reasonText: "Claims payment was done yesterday via NEFT.",
        secondarySignals: ["payment_reference"],
      }),
      reply({
        body: "Payment done yesterday via NEFT. UTR: HDFCN52026122104471. Please check.",
      }),
    );
    expect(result.reason).toContain("Claims payment was done yesterday via NEFT.");
    expect(result.reason).toContain("payment reference HDFCN52026122104471");
    expect(result.activities[1].reason).toContain("HDFCN52026122104471");
  });

  it("latest reply wins: #4 paid supersedes #3 dispute on the same invoice", () => {
    const result = applyOutcome(
      invoice({
        invoiceNo: "INV-103",
        status: "disputed",
        attentionReason: "dispute",
        attachedAt: new Date(RECEIVED_AT.getTime() - HOUR_MS),
      }),
      analysis({
        classification: "paid",
        targetInvoices: ["INV-103"],
        promisedDateRaw: null,
        promisedDate: null,
        reasonText: "Already paid; latest reply supersedes the earlier dispute.",
      }),
      reply({ receivedAt: RECEIVED_AT }),
    );
    expect(result.fromStatus).toBe("disputed");
    expect(result.fromAttentionReason).toBe("dispute");
    expect(result.toStatus).toBe("waiting_confirmation");
    expect(result.toAttentionReason).toBe("says_paid");
    expect(result.activities[0].metadataJson).toMatchObject({
      fromStatus: "disputed",
      toStatus: "waiting_confirmation",
      fromAttentionReason: "dispute",
      toAttentionReason: "says_paid",
    });
  });

  it("latest reply wins: a new promise supersedes a previous promise and deactivates its active schedule", () => {
    const result = applyOutcome(
      invoice({ status: "promised", attentionReason: null }),
      analysis({
        promisedDateRaw: "5th Jan",
        promisedDate: "2027-01-05",
        promisedAmountInr: 50000,
      }),
      reply(),
    );
    expect(result.toStatus).toBe("promised");
    expect(result.deactivateActivePromiseSchedules).toBe(true);
    expect(result.newPromiseSchedule).toMatchObject({
      promisedDate: "2027-01-05",
      promisedAmountInr: 50000,
      state: "active",
    });
    expect(result.activities.map((a) => a.eventType)).toEqual(["status_changed"]);
  });

  it("other: keeps the current state/attention and leaves playbook schedule untouched", () => {
    const chasing = applyOutcome(
      invoice(),
      analysis({
        classification: "other",
        promisedDateRaw: null,
        promisedDate: null,
        reasonText: "Out-of-office auto-reply.",
        secondarySignals: ["out_of_office"],
      }),
      reply(),
    );
    expect(chasing).toMatchObject({
      kind: "other",
      changed: false,
      fromStatus: "chasing",
      toStatus: "chasing",
      patch: null,
      activities: [],
    });

    const promised = applyOutcome(
      invoice({ status: "promised", attentionReason: null }),
      analysis({ classification: "other", promisedDateRaw: null, promisedDate: null }),
      reply(),
    );
    expect(promised).toMatchObject({
      kind: "other",
      toStatus: "promised",
      toAttentionReason: null,
      patch: null,
    });
  });

  it("does not reopen a confirmed paid or closed invoice", () => {
    for (const status of ["paid", "closed"] as InvoiceStatus[]) {
      const result = applyOutcome(
        invoice({ status, attentionReason: null, attachedAt: null }),
        analysis({ classification: "paid", promisedDateRaw: null, promisedDate: null }),
        reply(),
      );
      expect(result).toMatchObject({
        kind: "ignored_terminal",
        changed: false,
        fromStatus: status,
        toStatus: status,
        patch: null,
        activities: [],
      });
    }
  });
});

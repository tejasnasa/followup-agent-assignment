import { describe, expect, it } from "vitest";

import { DAY_MS, HOUR_MS } from "../lib/clock";
import {
  computeNextStep,
  formatCalendarDate,
  formatElapsedCompact,
  formatInr,
  formatUtcTimestamp,
} from "../lib/workspace";

const T0 = new Date("2026-12-25T03:30:00.000Z"); // 25 Dec 2026 09:00 IST
const STEPS = [
  { step: 1, name: "Reminder", day: 0 },
  { step: 2, name: "Follow-up", day: 3 },
  { step: 3, name: "Final notice", day: 7 },
];

describe("Phase 7 workspace helpers — computeNextStep", () => {
  it("returns the next unsent playbook step at chase_started_at + day days", () => {
    const plan = computeNextStep({
      invoice: {
        status: "chasing",
        attentionReason: null,
        chaseStartedAt: T0,
        resumeRequestedAt: null,
      },
      history: [{ stepNo: 1, sentAt: T0 }],
      steps: STEPS,
      virtualNow: T0,
    });
    expect(plan).toEqual({
      kind: "playbook_step",
      label: "Step 2 · Follow-up",
      step: 2,
      dueAt: new Date(T0.getTime() + 3 * DAY_MS),
      overdue: false,
    });
  });

  it("marks a due step overdue when the virtual clock has reached/passed it", () => {
    const plan = computeNextStep({
      invoice: {
        status: "chasing",
        attentionReason: null,
        chaseStartedAt: T0,
        resumeRequestedAt: null,
      },
      history: [{ stepNo: 1, sentAt: T0 }],
      steps: STEPS,
      virtualNow: new Date(T0.getTime() + 3 * DAY_MS),
    });
    expect(plan).toMatchObject({
      kind: "playbook_step",
      step: 2,
      overdue: true,
    });
  });

  it("queues the next unsent step immediately after a human resumes chasing", () => {
    const resumeAt = new Date(T0.getTime() + 2 * HOUR_MS);
    const plan = computeNextStep({
      invoice: {
        status: "chasing",
        attentionReason: null,
        chaseStartedAt: T0,
        resumeRequestedAt: resumeAt,
      },
      history: [{ stepNo: 1, sentAt: T0 }],
      steps: STEPS,
      virtualNow: resumeAt,
    });
    expect(plan).toMatchObject({
      kind: "playbook_step",
      label: "Step 2 · Follow-up",
      step: 2,
      dueAt: resumeAt,
      overdue: true,
    });
  });

  it("schedules a fresh final notice 24h after resume when every step was already sent", () => {
    const resumeAt = new Date(T0.getTime() + DAY_MS);
    const plan = computeNextStep({
      invoice: {
        status: "chasing",
        attentionReason: null,
        chaseStartedAt: T0,
        resumeRequestedAt: resumeAt,
      },
      history: [
        { stepNo: 1, sentAt: T0 },
        { stepNo: 2, sentAt: new Date(T0.getTime() + 3 * DAY_MS) },
        { stepNo: 3, sentAt: new Date(T0.getTime() + 7 * DAY_MS) },
      ],
      steps: STEPS,
      virtualNow: resumeAt,
    });
    expect(plan).toEqual({
      kind: "final_reissue",
      label: "Fresh Final notice after resume",
      step: 3,
      dueAt: new Date(resumeAt.getTime() + 24 * HOUR_MS),
      overdue: false,
    });
  });

  it("after the final step, points at the no-reply handover check using the latest final notice", () => {
    const latestFinalSentAt = new Date(T0.getTime() + 9 * DAY_MS);
    const plan = computeNextStep({
      invoice: {
        status: "chasing",
        attentionReason: null,
        chaseStartedAt: T0,
        resumeRequestedAt: null,
      },
      history: [
        { stepNo: 3, sentAt: new Date(T0.getTime() + 7 * DAY_MS) }, // original
        { stepNo: 3, sentAt: latestFinalSentAt }, // reissued after resume
      ],
      steps: STEPS,
      virtualNow: new Date(latestFinalSentAt.getTime() + 23 * HOUR_MS),
    });
    expect(plan).toEqual({
      kind: "no_reply_check",
      label: "No-reply check (24h after Final notice)",
      step: 3,
      dueAt: new Date(latestFinalSentAt.getTime() + 24 * HOUR_MS),
      overdue: false,
    });
  });

  it("shows the promise-date check for a live promise and respects past dates", () => {
    const alertAt = new Date(T0.getTime() + 5 * DAY_MS);
    const plan = computeNextStep({
      invoice: {
        status: "promised",
        attentionReason: null,
        chaseStartedAt: T0,
        resumeRequestedAt: null,
      },
      history: [{ stepNo: 1, sentAt: T0 }],
      steps: STEPS,
      promiseAlertAt: alertAt,
      virtualNow: new Date(alertAt.getTime() - HOUR_MS),
    });
    expect(plan).toEqual({
      kind: "promise_check",
      label: "Promise date check",
      step: null,
      dueAt: alertAt,
      overdue: false,
    });

    const overdue = computeNextStep({
      invoice: {
        status: "promised",
        attentionReason: null,
        chaseStartedAt: T0,
        resumeRequestedAt: null,
      },
      history: [{ stepNo: 1, sentAt: T0 }],
      steps: STEPS,
      promiseAlertAt: alertAt,
      virtualNow: alertAt,
    });
    expect(overdue?.overdue).toBe(true);
  });

  it("returns null for handed-over, terminal, new and unstarted chases", () => {
    expect(
      computeNextStep({
        invoice: {
          status: "chasing",
          attentionReason: "no_reply",
          chaseStartedAt: T0,
          resumeRequestedAt: null,
        },
        history: [],
        steps: STEPS,
        virtualNow: T0,
      }),
    ).toBeNull();
    expect(
      computeNextStep({
        invoice: {
          status: "paid",
          attentionReason: null,
          chaseStartedAt: T0,
          resumeRequestedAt: null,
        },
        history: [],
        steps: STEPS,
        virtualNow: T0,
      }),
    ).toBeNull();
    expect(
      computeNextStep({
        invoice: {
          status: "new",
          attentionReason: null,
          chaseStartedAt: null,
          resumeRequestedAt: null,
        },
        history: [],
        steps: STEPS,
        virtualNow: T0,
      }),
    ).toBeNull();
    expect(
      computeNextStep({
        invoice: {
          status: "chasing",
          attentionReason: null,
          chaseStartedAt: null,
          resumeRequestedAt: null,
        },
        history: [],
        steps: STEPS,
        virtualNow: T0,
      }),
    ).toBeNull();
  });
});

describe("Phase 7 workspace helpers — display formatting", () => {
  it("formats whole-rupee INR amounts in Indian grouping", () => {
    expect(formatInr(167610)).toBe("₹1,67,610");
    expect(formatInr(75090)).toBe("₹75,090");
    expect(formatInr(null)).toBe("—");
  });

  it("formats calendar dates and UTC timestamps deterministically", () => {
    expect(formatCalendarDate("2026-12-30")).toBe("30 Dec 2026");
    expect(formatCalendarDate(null)).toBe("—");
    expect(formatUtcTimestamp(T0)).toBe("25 Dec 2026, 03:30 UTC");
    expect(formatUtcTimestamp(T0, { seconds: true, compact: true })).toBe(
      "25 Dec, 03:30:00 UTC",
    );
  });

  it("formats time-in-queue compactly and clamps future timestamps", () => {
    expect(formatElapsedCompact(T0, new Date(T0.getTime() - HOUR_MS))).toBe(
      "just now",
    );
    expect(formatElapsedCompact(T0, new Date(T0.getTime() + 45 * 60_000))).toBe(
      "45m",
    );
    expect(formatElapsedCompact(T0, new Date(T0.getTime() + 2 * HOUR_MS + 5 * 60_000))).toBe(
      "2h 5m",
    );
    expect(
      formatElapsedCompact(
        T0,
        new Date(T0.getTime() + 3 * DAY_MS + 4 * HOUR_MS),
      ),
    ).toBe("3d 4h");
  });
});

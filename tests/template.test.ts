import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildMessageId,
  formatDueDate,
  formatIndianRupees,
  renderPlaybookStep,
  renderTemplate,
} from "../lib/template";
import { parsePlaybook } from "../lib/seed-plan";

const playbookJson = readFileSync(
  path.join(process.cwd(), "data/playbook.json"),
  "utf8",
);
const steps = parsePlaybook(playbookJson);

const invoice = {
  invoiceNo: "INV-101",
  contactName: "Rakesh Sharma",
  amountInr: 75090,
  dueDate: "2026-11-30",
};

describe("INR formatting", () => {
  it("uses Indian digit grouping", () => {
    expect(formatIndianRupees(75090)).toBe("75,090");
    expect(formatIndianRupees(449460)).toBe("4,49,460");
    expect(formatIndianRupees(584590)).toBe("5,84,590");
    expect(formatIndianRupees(86610)).toBe("86,610");
    expect(formatIndianRupees(10000000)).toBe("1,00,00,000");
    expect(formatIndianRupees(999)).toBe("999");
    expect(formatIndianRupees(1000)).toBe("1,000");
    expect(formatIndianRupees(0)).toBe("0");
  });
});

describe("due date formatting", () => {
  it("is readable and keeps the raw ISO date visible", () => {
    expect(formatDueDate("2026-11-30")).toBe("30 Nov 2026 (2026-11-30)");
    expect(formatDueDate("2027-01-05")).toBe("5 Jan 2027 (2027-01-05)");
    expect(formatDueDate("not-a-date")).toBe("not-a-date");
  });
});

describe("playbook rendering", () => {
  it("fills every placeholder for the day-0 reminder", () => {
    const rendered = renderPlaybookStep(steps[0], invoice);
    expect(rendered.subject).toBe("Payment reminder: INV-101");
    expect(rendered.body).toContain("Dear Rakesh Sharma,");
    expect(rendered.body).toContain("invoice INV-101 for Rs 75,090");
    expect(rendered.body).toContain(
      "due on 30 Nov 2026 (2026-11-30), is still outstanding",
    );
    expect(rendered.body).not.toMatch(/\{[a-z_]+\}/);
  });

  it("renders follow-up and final notice templates", () => {
    const followUp = renderPlaybookStep(steps[1], {
      ...invoice,
      invoiceNo: "INV-109",
      amountInr: 449460,
    });
    expect(followUp.subject).toBe("Following up: INV-109");
    expect(followUp.body).toContain("Rs 4,49,460");
    expect(followUp.body).toContain("We have not yet received payment or a response.");

    const final = renderPlaybookStep(steps[2], invoice);
    expect(final.subject).toBe("Final notice: INV-101 overdue");
    expect(final.body).toContain("remains unpaid since 30 Nov 2026 (2026-11-30)");
    expect(final.body).toContain("final reminder");
  });

  it("leaves unknown placeholders untouched", () => {
    expect(renderTemplate("Hi {contact_name}, {unknown}", invoice)).toBe(
      "Hi Rakesh Sharma, {unknown}",
    );
  });
});

describe("Message-ID generation", () => {
  it("is deterministic and threads retries with a round suffix", () => {
    expect(buildMessageId("INV-101", 1)).toBe("<inv-101.step-1@followup.agent>");
    expect(buildMessageId("INV-101", 3, 1)).toBe(
      "<inv-101.step-3@followup.agent>",
    );
    expect(buildMessageId("INV-101", 3, 2)).toBe(
      "<inv-101.step-3.r2@followup.agent>",
    );
  });
});

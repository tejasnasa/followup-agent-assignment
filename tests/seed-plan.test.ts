import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildSeedPlan,
  deriveReservedTestEmail,
  deriveTestEmail,
  isForbiddenEmail,
  parseInboxMap,
  parsePlaybook,
  slugifyCustomer,
} from "../lib/seed-plan";

const root = process.cwd();
const invoicesCsv = readFileSync(path.join(root, "data/invoices.csv"), "utf8");
const playbookJson = readFileSync(path.join(root, "data/playbook.json"), "utf8");

function planWith(
  overrides: Partial<Parameters<typeof buildSeedPlan>[0]> = {},
) {
  return buildSeedPlan({ invoicesCsv, playbookJson, ...overrides });
}

function editedPlaybook(mutate: (doc: { steps: Record<string, unknown>[] }) => void) {
  const doc = JSON.parse(playbookJson);
  mutate(doc);
  return JSON.stringify(doc);
}

describe("seed plan from data/ fixtures", () => {
  it("produces 20 customers / 43 invoices / 3 playbook steps", () => {
    const plan = planWith();
    expect(plan.summary.invoiceCount).toBe(43);
    expect(plan.summary.customerCount).toBe(20);
    expect(plan.summary.playbookStepCount).toBe(3);
    expect(new Set(plan.invoices.map((i) => i.invoiceNo)).size).toBe(43);
    expect(new Set(plan.invoices.map((i) => i.customerName)).size).toBe(20);
  });

  it("keeps the source invoice fields intact", () => {
    const plan = planWith();
    expect(plan.invoices[0]).toMatchObject({
      invoiceNo: "INV-101",
      customerName: "Sharma Traders",
      contactName: "Rakesh Sharma",
      invoiceDate: "2026-10-31",
      dueDate: "2026-11-30",
      amountInr: 75090,
    });
    expect(plan.invoices.find((i) => i.invoiceNo === "INV-132")).toMatchObject({
      customerName: "Trident Hardware Mart",
      amountInr: 584590,
    });
    expect(plan.invoices.find((i) => i.invoiceNo === "INV-143")).toMatchObject({
      customerName: "Highway Freight Carriers",
      invoiceDate: "2026-11-02",
      dueDate: "2026-12-02",
      amountInr: 86610,
    });
  });

  it("loads the playbook steps from JSON (not hardcoded)", () => {
    const plan = planWith();
    expect(plan.playbookSteps.map((s) => [s.step, s.name, s.day])).toEqual([
      [1, "Reminder", 0],
      [2, "Follow-up", 3],
      [3, "Final notice", 7],
    ]);
    expect(plan.playbookSteps[0].subject).toBe("Payment reminder: {invoice_no}");
    expect(plan.playbookSteps[2].body).toContain("final reminder");

    const changed = editedPlaybook((doc) => {
      doc.steps[0].name = "Heads-up";
      doc.steps[0].day = 1;
    });
    expect(planWith({ playbookJson: changed }).playbookSteps[0]).toMatchObject({
      name: "Heads-up",
      day: 1,
    });
  });

  it("replaces every placeholder email; nothing can go to example.com", () => {
    const plan = planWith();
    const emails = plan.invoices.map((i) => i.contactEmail);
    expect(plan.summary.emailSources).toEqual({
      inbox_map: 0,
      test_inbox_alias: 0,
      reserved_fallback: 20,
    });
    expect(new Set(emails).size).toBe(20);
    for (const email of emails) {
      expect(email).toMatch(/^test\+[a-z0-9-]+@followup\.invalid$/);
      expect(isForbiddenEmail(email)).toBe(false);
    }
    expect(emails[0]).toBe("test+sharma-traders@followup.invalid");
    expect(emails[42]).toBe("test+highway-freight-carriers@followup.invalid");
    // All invoices for one customer share that customer's test address.
    const sharma = plan.invoices.filter((i) => i.customerName === "Sharma Traders");
    expect(sharma.map((i) => i.contactEmail)).toEqual([
      "test+sharma-traders@followup.invalid",
      "test+sharma-traders@followup.invalid",
    ]);
  });

  it("derives unique per-customer plus-aliases from TEST_INBOX", () => {
    const plan = planWith({ testInbox: "Agent+TAG@Mail.Test" });
    expect(plan.summary.emailSources).toEqual({
      inbox_map: 0,
      test_inbox_alias: 20,
      reserved_fallback: 0,
    });
    expect(plan.summary.emailMode).toBe("TEST_INBOX aliases (20)");
    const emails = plan.invoices.map((i) => i.contactEmail);
    expect(new Set(emails).size).toBe(20);
    expect(emails[0]).toBe("agent+sharma-traders@mail.test");
    expect(emails[7]).toBe("agent+mehta-logistics@mail.test");
    expect(
      plan.invoices.find((i) => i.invoiceNo === "INV-107")?.contactEmail,
    ).toBe("agent+deccan-agro-exports@mail.test");
    for (const email of emails) {
      const local = email.split("@")[0];
      expect(local.length).toBeLessThanOrEqual(64);
      expect(email.endsWith("@mail.test")).toBe(true);
    }
  });

  it("lets data/inboxes.csv override TEST_INBOX per customer", () => {
    const inboxesCsv = [
      "customer,test_email",
      "Sharma Traders,ap+sharma@inbox.test",
      "Kaveri Steel Works,ap+kaveri@inbox.test",
    ].join("\n");
    const plan = planWith({ inboxesCsv, testInbox: "agent@mail.test" });
    expect(plan.summary.emailSources).toEqual({
      inbox_map: 2,
      test_inbox_alias: 18,
      reserved_fallback: 0,
    });
    expect(plan.summary.emailMode).toBe(
      "inboxes.csv (2) + TEST_INBOX aliases (18)",
    );
    const recipient = (customerName: string) =>
      plan.invoices.find((i) => i.customerName === customerName)!.contactEmail;
    expect(recipient("Sharma Traders")).toBe("ap+sharma@inbox.test");
    expect(recipient("Kaveri Steel Works")).toBe("ap+kaveri@inbox.test");
    expect(recipient("Patel Packaging")).toBe("agent+patel-packaging@mail.test");
  });

  it("mixes inboxes.csv with the safe fallback when TEST_INBOX is absent", () => {
    const inboxesCsv = "customer,test_email\nSharma Traders,ap+sharma@inbox.test";
    const plan = planWith({ inboxesCsv, testInbox: null });
    expect(plan.summary.emailSources).toEqual({
      inbox_map: 1,
      test_inbox_alias: 0,
      reserved_fallback: 19,
    });
    expect(plan.invoices[0].contactEmail).toBe("ap+sharma@inbox.test");
    expect(plan.invoices[2].contactEmail).toBe(
      "test+kaveri-steel-works@followup.invalid",
    );
  });
});

describe("email helper rules", () => {
  it("slugifies customer names to safe plus-address tags", () => {
    expect(slugifyCustomer("Sharma Traders")).toBe("sharma-traders");
    expect(slugifyCustomer("  M/s. O'Brien & Co. — India! ")).toBe(
      "m-s-o-brien-co-india",
    );
    expect(slugifyCustomer("!!!")).toBe("");
  });

  it("caps long local parts at 64 characters", () => {
    const longInbox = `${"a".repeat(60)}@mail.test`;
    const derived = deriveTestEmail("A Very Long Customer Name Indeed", longInbox);
    expect(derived.split("@")[0].length).toBeLessThanOrEqual(64);
    expect(derived.endsWith("@mail.test")).toBe(true);
  });

  it("uses non-deliverable reserved domains for the fallback", () => {
    expect(deriveReservedTestEmail("Sharma Traders")).toBe(
      "test+sharma-traders@followup.invalid",
    );
    expect(isForbiddenEmail("x@example.com")).toBe(true);
    expect(isForbiddenEmail("x@sub.example.org")).toBe(true);
    expect(isForbiddenEmail("x@notexample.com")).toBe(false);
  });

  it("refuses example.com for TEST_INBOX and inboxes.csv", () => {
    expect(() => planWith({ testInbox: "agent@example.com" })).toThrow(
      /reserved example domain/,
    );
    expect(() =>
      planWith({ inboxesCsv: "customer,test_email\nSharma Traders,agent@example.org" }),
    ).toThrow(/reserved example domain/);
  });
});

describe("validation catches bad fixtures early", () => {
  it("rejects duplicate invoice numbers", () => {
    expect(() =>
      planWith({ invoicesCsv: invoicesCsv.replace("INV-102", "INV-101") }),
    ).toThrow(/duplicate invoice number INV-101/);
  });

  it("rejects a missing/renamed CSV header", () => {
    expect(() =>
      planWith({ invoicesCsv: invoicesCsv.replace("amount_inr", "amount") }),
    ).toThrow(/unexpected header/);
  });

  it("rejects non-integer or non-positive amounts", () => {
    expect(() =>
      planWith({ invoicesCsv: invoicesCsv.replace(",75090", ",-5") }),
    ).toThrow(/row 2.*whole number of rupees/);
    expect(() =>
      planWith({ invoicesCsv: invoicesCsv.replace(",75090", ",750.5") }),
    ).toThrow(/row 2.*whole number of rupees/);
  });

  it("rejects impossible dates and due dates before invoice dates", () => {
    expect(() =>
      planWith({ invoicesCsv: invoicesCsv.replace("2026-10-31", "2026-02-30") }),
    ).toThrow(/row 2.*not a real calendar date/);
  });

  it("rejects conflicting contact names for the same customer", () => {
    expect(() =>
      planWith({ invoicesCsv: invoicesCsv.replace("Rakesh Sharma", "Someone Else") }),
    ).toThrow(/conflicting contact names/);
  });

  it("rejects unknown playbook placeholders and out-of-order days", () => {
    expect(() =>
      planWith({
        playbookJson: editedPlaybook((doc) => {
          doc.steps[0].body = `${doc.steps[0].body} {bogus_field}`;
        }),
      }),
    ).toThrow(/unknown placeholder \{bogus_field\}/);

    expect(() =>
      planWith({
        playbookJson: editedPlaybook((doc) => {
          doc.steps[0].day = 4;
        }),
      }),
    ).toThrow(/scheduled before/);
  });

  it("rejects malformed playbook JSON and duplicate steps", () => {
    expect(() => parsePlaybook("{not json")).toThrow(/invalid JSON/);
    expect(() =>
      planWith({
        playbookJson: editedPlaybook((doc) => {
          doc.steps[1].step = 1;
        }),
      }),
    ).toThrow(/duplicate step number 1/);
  });

  it("rejects inbox mappings for unknown customers, duplicates or collisions", () => {
    expect(() =>
      planWith({ inboxesCsv: "customer,test_email\nNobody,agent+nobody@mail.test" }),
    ).toThrow(/does not match any customer/);

    expect(() =>
      parseInboxMap(
        "customer,test_email\nSharma Traders,a@mail.test\nSharma Traders,b@mail.test",
      ),
    ).toThrow(/duplicate mapping/);

    expect(() =>
      planWith({
        inboxesCsv: [
          "customer,test_email",
          "Sharma Traders,shared@mail.test",
          "Kaveri Steel Works,shared@mail.test",
        ].join("\n"),
      }),
    ).toThrow(/assigned to both/);
  });
});

import { readFileSync } from "node:fs";
import path from "node:path";

import { and, asc, count, desc, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "../db/schema";
import {
  activityLog,
  emailMessages,
  invoices,
  replyMatches,
} from "../db/schema";
import { seedPlanToDatabase } from "../db/seed";
import { loadSeedPlanFromFixtures } from "../lib/fixtures";
import {
  buildSampleReplyMessage,
  ingestInboundMessage,
  parseSampleReplies,
  pollImapInbox,
  SAMPLE_NEW_AP_ADDRESS,
  type FetchedImapMessage,
  type ImapInboxFetcher,
} from "../lib/inbound";
import { startRun } from "../lib/scheduler/run";
import { runTick } from "../lib/scheduler/tick";
import { buildMessageId } from "../lib/template";

const testUrl = process.env.TEST_DATABASE_URL;
const describeDb = testUrl ? describe : describe.skip;

const root = process.cwd();
const T0 = new Date("2026-12-26T00:00:00.000Z");
const plan = loadSeedPlanFromFixtures(root, { testInbox: "agent@verify.test" });
const fixtures = parseSampleReplies(
  readFileSync(path.join(root, "data", "sample_replies.md"), "utf8"),
);

function fixture(number: number) {
  const found = fixtures.find((item) => item.number === number);
  if (!found) throw new Error(`missing sample fixture ${number}`);
  return found;
}

describeDb("Phase 4 inbound ingestion + matching against Postgres", () => {
  let pool: Pool;
  let db: NodePgDatabase<typeof schema>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: testUrl, max: 5 });
    db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: path.join(root, "drizzle") });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await seedPlanToDatabase(plan, testUrl!);
    // Day-0 tick creates the outbound step-1 Message-IDs used by thread matching.
    await startRun(db, { realNow: T0, timeScale: 2880 });
    const tick = await runTick(db, { realNow: T0 });
    expect(tick.status).toBe("ok");
    expect(tick.counts.emailsSent).toBe(43);
  });

  async function invoiceRow(invoiceNo: string) {
    const [row] = await db.select().from(invoices).where(eq(invoices.invoiceNo, invoiceNo));
    if (!row) throw new Error(`missing invoice ${invoiceNo}`);
    return row;
  }

  async function inboundFor(messageId: string) {
    const [row] = await db
      .select()
      .from(emailMessages)
      .where(and(eq(emailMessages.direction, "in"), eq(emailMessages.messageId, messageId)));
    return row;
  }

  async function matchesFor(replyId: number) {
    return db
      .select({
        invoiceNo: invoices.invoiceNo,
        role: replyMatches.role,
        basis: replyMatches.basis,
      })
      .from(replyMatches)
      .innerJoin(invoices, eq(replyMatches.invoiceId, invoices.id))
      .where(eq(replyMatches.replyId, replyId))
      .orderBy(asc(replyMatches.id));
  }

  async function inboundCount() {
    const [row] = await db
      .select({ value: count() })
      .from(emailMessages)
      .where(eq(emailMessages.direction, "in"));
    return Number(row?.value ?? 0);
  }

  async function activityCount() {
    const [row] = await db.select({ value: count() }).from(activityLog);
    return Number(row?.value ?? 0);
  }

  it("ingests a reply once, stores raw+UID, links the matched invoice and logs reply_received", async () => {
    const built = buildSampleReplyMessage(fixture(1), { invoices: plan.invoices });
    const inv101 = await invoiceRow("INV-101");
    const activitiesBefore = await activityCount();

    const result = await ingestInboundMessage(db, built, { realNow: T0 });
    expect(result).toMatchObject({
      status: "ingested",
      matchStatus: "matched",
      matchBasis: "thread",
      mentionedInvoiceNos: ["INV-101"],
      senderKnown: true,
      receivedAt: T0.toISOString(),
    });
    expect(result.replyId).toBeTypeOf("number");
    expect(result.activityId).toBeTypeOf("number");
    expect(result.matchedInvoices).toEqual([{ id: inv101.id, invoiceNo: "INV-101" }]);

    const messageId = built.messageId!;
    const row = await inboundFor(messageId);
    expect(row).toMatchObject({
      invoiceId: inv101.id,
      direction: "in",
      stepNo: null,
      messageId,
      inReplyTo: buildMessageId("INV-101", 1),
      references: buildMessageId("INV-101", 1),
      fromAddr: built.from,
      toAddr: built.to,
      subject: built.subject,
      body: built.body,
      sentAt: null,
      receivedAt: T0,
      uid: 10_001,
      source: "sim",
      matchStatus: "matched",
      matchBasis: "thread",
    });
    expect(row.rawMessage).toContain(`Message-ID: ${messageId}`);
    expect(row.rawMessage).toContain(`In-Reply-To: ${buildMessageId("INV-101", 1)}`);
    expect(row.rawMessage).toContain(built.body);
    expect(row.matchReason).toContain("In-Reply-To/References");
    expect(await matchesFor(row.id)).toEqual([
      { invoiceNo: "INV-101", role: "matched", basis: "thread" },
    ]);

    const [activity] = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.id, result.activityId!));
    expect(activity).toMatchObject({
      virtualTs: T0,
      realTs: T0,
      invoiceId: inv101.id,
      actor: "agent",
      eventType: "reply_received",
      summary: expect.stringContaining("matching INV-101"),
    });
    expect(activity.reason).toBe(row.matchReason);
    expect(activity.metadataJson).toMatchObject({
      replyId: row.id,
      messageId,
      matchStatus: "matched",
      matchBasis: "thread",
      matchedInvoices: [{ id: inv101.id, invoiceNo: "INV-101" }],
      senderKnown: true,
      source: "sim",
      uid: 10_001,
    });
    expect(await activityCount()).toBe(activitiesBefore + 1);

    // Phase 4 only ingests/matches; invoice status is untouched until Phase 6.
    expect((await invoiceRow("INV-101")).status).toBe("chasing");

    // Same Message-ID again: idempotent, no second row/activity.
    const duplicate = await ingestInboundMessage(db, built, { realNow: new Date(T0.getTime() + 5_000) });
    expect(duplicate).toMatchObject({
      status: "duplicate",
      replyId: row.id,
      matchStatus: "matched",
      matchBasis: "thread",
    });
    expect(await inboundCount()).toBe(1);
    expect(await activityCount()).toBe(activitiesBefore + 1);

    // Same source+UID with a different Message-ID is also a duplicate (UID dedupe).
    const sameUid = await ingestInboundMessage(
      db,
      { ...built, messageId: "<different-id-same-uid@inbound.followup.test>" },
      { realNow: T0 },
    );
    expect(sameUid).toMatchObject({ status: "duplicate", replyId: row.id });
    expect(await inboundCount()).toBe(1);
  });

  it("creates one reply linked to all three invoices for multi-invoice reply #11, and candidates when unthreaded", async () => {
    const built = buildSampleReplyMessage(fixture(11), { invoices: plan.invoices });
    const result = await ingestInboundMessage(db, built, { realNow: T0 });
    expect(result).toMatchObject({
      status: "ingested",
      matchStatus: "matched",
      matchBasis: "thread",
    });
    expect(result.matchedInvoices.map((item) => item.invoiceNo)).toEqual([
      "INV-109",
      "INV-110",
      "INV-111",
    ]);

    const row = await inboundFor(built.messageId!);
    const inv109 = await invoiceRow("INV-109");
    expect(row.invoiceId).toBe(inv109.id);
    expect(await matchesFor(row.id)).toEqual([
      { invoiceNo: "INV-109", role: "matched", basis: "thread" },
      { invoiceNo: "INV-110", role: "matched", basis: "thread" },
      { invoiceNo: "INV-111", role: "matched", basis: "thread" },
    ]);
    const [activity] = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.invoiceId, inv109.id))
      .orderBy(desc(activityLog.id))
      .limit(1);
    expect(activity.eventType).toBe("reply_received");
    expect(activity.metadataJson).toMatchObject({
      matchStatus: "matched",
      matchedInvoices: [
        { id: inv109.id, invoiceNo: "INV-109" },
        expect.objectContaining({ invoiceNo: "INV-110" }),
        expect.objectContaining({ invoiceNo: "INV-111" }),
      ],
    });

    // Without threading headers, three open invoices for the sender become
    // candidate links pending the Phase 5 classifier (not auto-decided).
    const unthreaded = buildSampleReplyMessage(fixture(11), {
      invoices: plan.invoices,
      includeThread: false,
    });
    const pending = await ingestInboundMessage(
      db,
      {
        ...unthreaded,
        // No thread headers and no invoice number anywhere: only the sender is known.
        subject: "Re: all three invoices",
        messageId: "<sample-11-unthreaded@inbound.followup.test>",
        uid: 20_011,
      },
      { realNow: T0 },
    );
    expect(pending).toMatchObject({
      status: "ingested",
      matchStatus: "needs_classifier",
      matchBasis: "sender_candidates",
      matchedInvoices: [],
    });
    expect(pending.candidateInvoices.map((item) => item.invoiceNo)).toEqual([
      "INV-109",
      "INV-110",
      "INV-111",
    ]);
    const pendingRow = await inboundFor("<sample-11-unthreaded@inbound.followup.test>");
    expect(pendingRow.invoiceId).toBeNull();
    expect(await matchesFor(pendingRow.id)).toEqual([
      { invoiceNo: "INV-109", role: "candidate", basis: "sender_candidates" },
      { invoiceNo: "INV-110", role: "candidate", basis: "sender_candidates" },
      { invoiceNo: "INV-111", role: "candidate", basis: "sender_candidates" },
    ]);
  });

  it("matches unknown/new sender #15 by thread, logs it, and never changes the email on file", async () => {
    const inv115Before = await invoiceRow("INV-115");
    const built = buildSampleReplyMessage(fixture(15), { invoices: plan.invoices });
    expect(built.fromEmail).toBe(SAMPLE_NEW_AP_ADDRESS);

    const result = await ingestInboundMessage(db, built, { realNow: T0 });
    expect(result).toMatchObject({
      status: "ingested",
      matchStatus: "matched",
      matchBasis: "thread",
      senderKnown: false,
    });
    expect(result.matchedInvoices.map((item) => item.invoiceNo)).toEqual(["INV-115"]);

    const row = await inboundFor(built.messageId!);
    expect(row.matchStatus).toBe("matched");
    expect(await matchesFor(row.id)).toEqual([
      { invoiceNo: "INV-115", role: "matched", basis: "thread" },
    ]);

    const [activity] = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.id, result.activityId!));
    expect(activity.summary).toContain("unknown/new address");
    expect(activity.summary).toContain("contact on file unchanged");
    expect(activity.metadataJson).toMatchObject({
      senderKnown: false,
      fromEmail: SAMPLE_NEW_AP_ADDRESS,
    });

    const inv115After = await invoiceRow("INV-115");
    expect(inv115After.contactEmail).toBe(inv115Before.contactEmail);
    expect(inv115After.contactEmail).not.toBe(SAMPLE_NEW_AP_ADDRESS);
    expect(inv115After.status).toBe("chasing");
  });

  it("logs unresolvable mail as unmatched for the workspace, with no invoice links", async () => {
    const activitiesBefore = await activityCount();
    const input = {
      from: "Stranger <stranger@unmapped.test>",
      subject: "Question about a payment",
      body: "I saw an invoice but I am not sure which one.",
      messageId: "<stranger-unmatched@unmapped.test>",
      uid: 9_001,
      source: "sim" as const,
    };
    const result = await ingestInboundMessage(db, input, { realNow: T0 });
    expect(result).toMatchObject({
      status: "ingested",
      matchStatus: "unmatched",
      matchBasis: null,
      matchedInvoices: [],
      candidateInvoices: [],
      senderKnown: false,
    });
    expect(result.activityId).toBeTypeOf("number");
    expect(await activityCount()).toBe(activitiesBefore + 1);

    const row = await inboundFor(input.messageId);
    expect(row.invoiceId).toBeNull();
    expect(row.matchStatus).toBe("unmatched");
    expect(row.matchBasis).toBeNull();
    expect(row.matchReason).toMatch(/not associated with any invoice/i);
    expect(row.rawMessage).toContain("Subject: Question about a payment");
    expect(await matchesFor(row.id)).toEqual([]);

    const [activity] = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.id, result.activityId!));
    expect(activity).toMatchObject({
      eventType: "reply_received",
      invoiceId: null,
      actor: "agent",
      virtualTs: T0,
      summary: "Unmatched reply received from stranger@unmapped.test",
    });
    expect(activity.metadataJson).toMatchObject({
      matchStatus: "unmatched",
      senderKnown: false,
      matchedInvoices: [],
    });
  });

  it("polls unseen IMAP mail via the injectable fetcher, stores raw+UID, marks seen, and dedupes redelivery", async () => {
    const inv105 = await invoiceRow("INV-105");
    const raw = [
      `From: Hitesh Patel <${inv105.contactEmail}>`,
      "To: Accounts Receivable <accounts@followup.agent>",
      "Subject: Re: Payment reminder: INV-105",
      "Date: Sat, 26 Dec 2026 10:05:00 +0530",
      "Message-ID: <imap-reply-105@inbox.test>",
      `In-Reply-To: ${buildMessageId("INV-105", 1)}`,
      `References: ${buildMessageId("INV-105", 1)}`,
      'Content-Type: text/plain; charset="utf-8"',
      "",
      "Can you resend the invoice copy? We can't find it in our system.",
    ].join("\r\n");
    const fetched: FetchedImapMessage[] = [{ uid: 501, source: Buffer.from(raw, "utf8") }];
    const seen: number[] = [];
    let closed = 0;
    const makeFetcher = (): ImapInboxFetcher => ({
      async fetchUnseen() {
        return fetched;
      },
      async markSeen(uids) {
        seen.push(...uids);
      },
      async close() {
        closed += 1;
      },
    });
    const env = {
      INBOUND_TRANSPORT: "imap",
      IMAP_HOST: "imap.test.local",
      IMAP_USER: "inbox@test.local",
      IMAP_PASS: "secret",
    };

    const first = await pollImapInbox(db, {
      env,
      realNow: T0,
      fetcherFactory: () => makeFetcher(),
    });
    expect(first).toMatchObject({
      status: "ok",
      fetched: 1,
      ingested: 1,
      duplicates: 0,
      matched: 1,
      needsClassifier: 0,
      unmatched: 0,
      markedSeen: 1,
      fetchedUids: [501],
      errors: [],
    });
    expect(seen).toEqual([501]);
    expect(closed).toBe(1);

    const row = await inboundFor("<imap-reply-105@inbox.test>");
    expect(row).toMatchObject({
      invoiceId: inv105.id,
      direction: "in",
      uid: 501,
      source: "imap",
      rawMessage: raw,
      receivedAt: T0,
      matchStatus: "matched",
      matchBasis: "thread",
    });
    expect(row.fromAddr).toContain(inv105.contactEmail);
    expect(row.subject).toBe("Re: Payment reminder: INV-105");
    expect(await matchesFor(row.id)).toEqual([
      { invoiceNo: "INV-105", role: "matched", basis: "thread" },
    ]);

    // Crash-after-ingest simulation: same unseen message is fetched again;
    // Message-ID/source+UID dedupe prevents a second row/activity, then markSeen.
    const activitiesBefore = await activityCount();
    const redelivered = await pollImapInbox(db, {
      env,
      realNow: T0,
      fetcherFactory: () => makeFetcher(),
    });
    expect(redelivered).toMatchObject({
      status: "ok",
      fetched: 1,
      ingested: 0,
      duplicates: 1,
      matched: 0,
      markedSeen: 1,
      errors: [],
    });
    expect(seen).toEqual([501, 501]);
    expect(await inboundCount()).toBe(1);
    expect(await activityCount()).toBe(activitiesBefore);

    // Simulator transport leaves IMAP polling disabled.
    let factoryCalled = false;
    const disabled = await pollImapInbox(db, {
      env: { INBOUND_TRANSPORT: "sim" },
      fetcherFactory: () => {
        factoryCalled = true;
        return makeFetcher();
      },
    });
    expect(disabled.status).toBe("disabled");
    expect(disabled.fetched).toBe(0);
    expect(factoryCalled).toBe(false);
  });
});

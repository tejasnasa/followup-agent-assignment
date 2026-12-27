/**
 * Phase 8 — scripted full-cycle demo (and reset command).
 *
 *   npm run demo            seed -> start run -> day 0/3/7 emails -> inject all
 *                           41 sample replies as they "arrive" -> silence &
 *                           promise-date handovers -> human workspace actions
 *                           (all 8 action types) -> verify every Phase 8 check
 *                           -> leave a populated workspace behind.
 *   npm run demo -- --reset reset the run back to a clean seeded state.
 *
 * The script drives the real production pipeline end to end (scheduler,
 * simulator ingest/matching, DeepSeek classification, outcome application and
 * workspace actions) against DATABASE_URL. It makes one live classifier call
 * per reply (41 calls, roughly $0.006 at DeepSeek flash prices).
 *
 * Virtual time is deterministic: every pipeline call receives the same frozen
 * `realNow`, and the run clock is advanced only through the scheduler's own
 * fast-forward offsets. Outbound mail is forced to the simulated transport
 * unless you pass `--real-mail`.
 *
 * Options:
 *   --reset             Reset the run and exit (keeps invoices/playbook).
 *   --real-mail         Use MAIL_TRANSPORT from the environment (sends real mail).
 *   --time-scale <n>    Run time scale (default 4320 = 1 virtual day per 20s).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { config } from "dotenv";

const root = process.cwd();
config({ path: path.join(root, ".env.local"), quiet: true });
config({ path: path.join(root, ".env"), quiet: true });

function getArg(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const eq = args.find((arg) => arg.startsWith(prefix));
  if (eq) return eq.slice(prefix.length);
  const index = args.indexOf(name);
  if (index !== -1 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function usage(): string {
  return [
    "Usage:",
    "  npm run demo                     Full scripted demo (wipes + re-seeds the app tables)",
    "  npm run demo -- --reset          Reset the run back to a clean seeded state",
    "  npm run demo -- --real-mail      Send through MAIL_TRANSPORT from the environment",
    "  npm run demo -- --time-scale N   Time scale for the run (default 4320 = 1 day / 20s)",
  ].join("\n");
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(usage());
  process.exit(0);
}

const resetOnly = args.includes("--reset");
const realMail = args.includes("--real-mail");
const timeScaleArg = getArg(args, "--time-scale");
const DEMO_TIME_SCALE = timeScaleArg === undefined ? 4320 : Number(timeScaleArg);
if (!Number.isFinite(DEMO_TIME_SCALE) || DEMO_TIME_SCALE <= 0) {
  console.error("--time-scale must be a number greater than 0");
  process.exit(1);
}

if (!realMail) process.env.MAIL_TRANSPORT = "sim";

if (!resetOnly && !process.env.DEEPSEEK_API_KEY?.trim()) {
  console.error(
    "DEEPSEEK_API_KEY is required for `npm run demo` (reply classification). Add it to .env.local.",
  );
  process.exit(1);
}

const { and, asc, eq } = await import("drizzle-orm");

const { getDb, getPool } = await import("../db/index");
const { emailMessages, invoices, promiseSchedule, runs } = await import("../db/schema");
const { virtualNow: computeVirtualNow } = await import("../lib/clock");
const { seedPlanToDatabase } = await import("../db/seed");
const { ingestAndClassifyReply } = await import("../lib/classify");
const { loadSeedPlanFromFixtures } = await import("../lib/fixtures");
const {
  buildSampleReplyMessage,
  parseSampleReplies,
  parseSimReplyInput,
} = await import("../lib/inbound");
const {
  changeTimeScale,
  fastForwardBy,
  fastForwardTo,
  resetRun,
  startRun,
} = await import("../lib/scheduler/run");
const { runTick } = await import("../lib/scheduler/tick");
const { performWorkspaceAction } = await import("../lib/workspace/actions");
const { getWorkspaceDashboard } = await import("../lib/workspace/dashboard");

const DAY_SECONDS = 86_400;
const failures: string[] = [];

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

function info(message: string): void {
  console.log(`  ${message}`);
}

function check(condition: boolean, message: string): void {
  if (condition) {
    console.log(`  \u2713 ${message}`);
  } else {
    console.log(`  \u2717 ${message}`);
    failures.push(message);
  }
}

function formatTime(date: Date): string {
  return date.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

const db = getDb();

async function invoiceByNo(invoiceNo: string) {
  const [row] = await db
    .select()
    .from(invoices)
    .where(eq(invoices.invoiceNo, invoiceNo))
    .limit(1);
  if (!row) throw new Error(`Invoice ${invoiceNo} is not seeded`);
  return row;
}

async function outboundFor(invoiceId: number) {
  return db
    .select()
    .from(emailMessages)
    .where(
      and(eq(emailMessages.invoiceId, invoiceId), eq(emailMessages.direction, "out")),
    )
    .orderBy(asc(emailMessages.sentAt), asc(emailMessages.id));
}

async function printWorkspace(label: string, referenceNow: Date): Promise<void> {
  const dash = await getWorkspaceDashboard(db);
  // The dashboard reads the live clock. The scripted run uses a frozen real-time
  // reference (`referenceNow`), so show the virtual time as the script sees it.
  const [activeRun] = await db
    .select()
    .from(runs)
    .where(eq(runs.status, "active"))
    .limit(1);
  const scriptVirtualNow = activeRun ? computeVirtualNow(activeRun, referenceNow) : null;
  const scriptDay = activeRun
    ? (scriptVirtualNow!.getTime() - activeRun.startedAtReal.getTime()) / 86_400_000
    : 0;
  const byReason = new Map<string, number>();
  for (const item of dash.attentionItems) {
    byReason.set(item.attentionReason, (byReason.get(item.attentionReason) ?? 0) + 1);
  }
  const reasons =
    [...byReason.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([reason, n]) => `${reason} ${n}`)
      .join(", ") || "none";
  console.log(`  ${label}`);
  info(
    `Virtual ${scriptVirtualNow ? formatTime(scriptVirtualNow) : "n/a"} (day ${scriptDay.toFixed(2)}, ${activeRun?.timeScale ?? 1}\u00d7)`,
  );
  info(
    `Invoices (${dash.invoiceCount}): ${Object.entries(dash.statusCounts)
      .map(([status, n]) => `${status} ${n}`)
      .join(", ")}`,
  );
  info(`Needs attention (${dash.attentionCount}): ${reasons}`);
  info(`Activity entries: ${dash.activityCount}`);
  const inbound = dash.inboundCounts;
  info(
    `Inbound replies: ${inbound.total} received, ${inbound.classified} classified, ${inbound.needsReview} need review, ${inbound.unmatched} unmatched`,
  );
}

async function main(): Promise<void> {
  if (resetOnly) {
    const result = await resetRun(db);
    section("Reset");
    info(
      `Runs reset: ${result.runsReset}, invoices back to new: ${result.invoicesReset}, messages deleted: ${result.messagesDeleted}, activities deleted: ${result.activitiesDeleted}`,
    );
    info("Run `npm run demo` (or Start run in the workspace) to run the full story again.");
    return;
  }

  if (!realMail && process.env.MAIL_TRANSPORT !== "sim") {
    throw new Error("Demo failed to force MAIL_TRANSPORT=sim");
  }

  // The script freezes the real-time reference at NOW so the virtual timeline is
  // exact even while live classifier calls take a couple of seconds each. All
  // clock movement goes through the scheduler's fast-forward offsets.
  const NOW = new Date();
  const databaseUrl =
    process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL ?? "";
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is not set. Run `vercel env pull .env.local` or fill .env.local.",
    );
  }

  const plan = loadSeedPlanFromFixtures(root);
  const fixtures = parseSampleReplies(
    readFileSync(path.join(root, "data", "sample_replies.md"), "utf8"),
  );
  const fixtureByNo = new Map(fixtures.map((fixture) => [fixture.number, fixture]));

  section("1. Reset + seed");
  const summary = await seedPlanToDatabase(plan, databaseUrl);
  info(
    `Seeded ${summary.invoiceCount} invoices, ${summary.customerCount} customers, ${summary.playbookStepCount} playbook steps`,
  );
  info(`Mail transport: ${process.env.MAIL_TRANSPORT} (pass --real-mail to use SMTP)`);

  section("2. Start run + day-0 reminders");
  const started = await startRun(db, { timeScale: DEMO_TIME_SCALE, realNow: NOW });
  info(
    `Run #${started.run.id} active at ${DEMO_TIME_SCALE}\u00d7 (1 virtual day = ${(86_400 / DEMO_TIME_SCALE).toFixed(1)}s) \u2014 ${started.invoicesStarted} invoices chasing`,
  );
  const day0Tick = await runTick(db, { realNow: NOW });
  info(
    `Day-0 tick: ${day0Tick.counts.emailsSent} reminders sent (${day0Tick.emailsFailed.length} failed)`,
  );
  check(
    day0Tick.counts.emailsSent === summary.invoiceCount,
    `all ${summary.invoiceCount} day-0 reminders went out`,
  );

  // -------------------------------------------------------------------------
  // Reply injection helpers
  // -------------------------------------------------------------------------
  const replyStats = {
    injected: 0,
    classifications: new Map<string, number>(),
    unmatched: [] as number[],
    needsReview: [] as number[],
  };

  async function injectSamples(numbers: number[], label: string): Promise<void> {
    section(label);
    for (const number of numbers) {
      const fixture = fixtureByNo.get(number);
      if (!fixture) throw new Error(`Sample reply #${number} was not found`);
      const input = await parseSimReplyInput(buildSampleReplyMessage(fixture, plan));
      const result = await ingestAndClassifyReply(db, input, { realNow: NOW });
      replyStats.injected += 1;

      const classified = result.classification?.classification;
      if (classified) {
        replyStats.classifications.set(
          classified.classification,
          (replyStats.classifications.get(classified.classification) ?? 0) + 1,
        );
        if (classified.needsReview) replyStats.needsReview.push(number);
      }
      if (result.matchStatus === "unmatched") replyStats.unmatched.push(number);

      const outcomes = result.classification?.outcome?.invoices ?? [];
      const outcomeText =
        outcomes.length > 0
          ? outcomes
              .map((outcome) => {
                const change = outcome.changed
                  ? `${outcome.fromStatus}\u2192${outcome.toStatus}`
                  : outcome.toStatus;
                return `${outcome.invoiceNo}: ${change}${outcome.attentionReason ? ` [${outcome.attentionReason}]` : ""}`;
              })
              .join("; ")
          : "(no invoice transition)";
      const statusLabel = classified
        ? `${classified.classification} (${Math.round(classified.confidence * 100)}%)${classified.needsReview ? " NEEDS REVIEW" : ""}`
        : `no classification (${result.matchStatus})`;
      info(`#${String(number).padStart(2, "0")} ${fixture.invoiceNos.join(", ")} \u2192 ${statusLabel} \u00b7 ${outcomeText}`);
    }
  }

  async function advanceAndTick(seconds: number, label: string) {
    const ff = await fastForwardBy(db, seconds, { realNow: NOW });
    const tick = await runTick(db, { realNow: NOW });
    section(label);
    info(`Clock fast-forwarded to ${formatTime(ff.virtualNow)}`);
    info(
      `Tick: ${tick.counts.emailsSent} emails sent, ${tick.counts.promisesFlagged} promises flagged, ${tick.counts.silenceFlagged} silence flagged (${tick.emailsFailed.length} failed)`,
    );
    if (tick.counts.emailsSent > 0) {
      const byStep = new Map<number, number>();
      for (const email of tick.emailsSent) {
        byStep.set(email.step, (byStep.get(email.step) ?? 0) + 1);
      }
      info(
        `Sent by step: ${[...byStep.entries()].map(([step, n]) => `step ${step} \u00d7${n}`).join(", ")}`,
      );
    }
    return tick;
  }

  // -------------------------------------------------------------------------
  // Day 0 replies
  // -------------------------------------------------------------------------
  // Fast responders, including the dispute -> paid supersede pair (#3, #4), the
  // auto-reply (#35) and out-of-office (#10) messages, and the past-date
  // promise (#36).
  await injectSamples(
    [1, 2, 3, 4, 5, 6, 7, 9, 10, 12, 14, 17, 18, 22, 27, 35, 36, 39, 40],
    "3. Day-0 replies arrive",
  );
  {
    const inv103 = await invoiceByNo("INV-103");
    check(
      inv103.status === "waiting_confirmation" && inv103.attentionReason === "says_paid",
      "INV-103: #4 \u201calready paid\u201d supersedes the #3 dispute (latest reply wins) \u2192 says_paid",
    );
    const inv137 = await invoiceByNo("INV-137");
    const inv108 = await invoiceByNo("INV-108");
    check(
      inv137.status === "chasing" && inv137.attentionReason === null,
      "Auto-reply #35 (INV-137) is treated as \u201cother\u201d and does NOT stop chasing",
    );
    check(
      inv108.status === "chasing" && inv108.attentionReason === null,
      "Out-of-office #10 (INV-108) is treated as \u201cother\u201d and does NOT stop chasing",
    );
  }

  // -------------------------------------------------------------------------
  // Day 3
  // -------------------------------------------------------------------------
  await advanceAndTick(3 * DAY_SECONDS, "4. Day 3 \u2014 follow-ups due");
  {
    const inv137 = await invoiceByNo("INV-137");
    const inv108 = await invoiceByNo("INV-108");
    const sent137 = await outboundFor(inv137.id);
    const sent108 = await outboundFor(inv108.id);
    check(
      sent137.length === 2 && sent108.length === 2,
      "Auto-reply (INV-137) and OOO (INV-108) invoices still received the day-3 follow-up",
    );
  }
  await injectSamples(
    [8, 13, 15, 16, 19, 23, 24, 28, 30, 31, 33, 34, 37, 38, 41],
    "5. Day-3 replies arrive",
  );

  // -------------------------------------------------------------------------
  // Day 7
  // -------------------------------------------------------------------------
  await advanceAndTick(4 * DAY_SECONDS, "6. Day 7 \u2014 final notices due");
  {
    const inv137 = await invoiceByNo("INV-137");
    const inv108 = await invoiceByNo("INV-108");
    const sent137 = await outboundFor(inv137.id);
    const sent108 = await outboundFor(inv108.id);
    check(
      sent137.length === 3 && sent108.length === 3,
      "Nudges did not stop chasing: auto-reply (INV-137) and OOO (INV-108) received the day-7 final notice",
    );
  }
  await injectSamples(
    [11, 20, 21, 25, 26, 29, 32],
    "7. Day-7 replies arrive",
  );
  {
    const multiA = await Promise.all(
      ["INV-109", "INV-110", "INV-111", "INV-132", "INV-133", "INV-134"].map(invoiceByNo),
    );
    check(
      multiA.every((inv) => inv.status === "promised"),
      "Multi-invoice replies #11 (INV-109/110/111) and #32 (INV-132/133/134) recorded a promise on every invoice",
    );
  }

  // -------------------------------------------------------------------------
  // Day 8: silence grace + promise checks
  // -------------------------------------------------------------------------
  await advanceAndTick(1 * DAY_SECONDS, "8. Day 8 \u2014 24h silence grace + promise dates");
  {
    const inv137 = await invoiceByNo("INV-137");
    const inv108 = await invoiceByNo("INV-108");
    check(
      inv137.attentionReason === "no_reply" && inv108.attentionReason === "no_reply",
      "Silence path: auto-reply/OOO-only invoices end in the workspace as no_reply after day 7 + 24h grace",
    );
    const noReplyCount = (
      await db
        .select({ id: invoices.id })
        .from(invoices)
        .where(eq(invoices.attentionReason, "no_reply"))
    ).length;
    check(noReplyCount >= 8, `Silence path flagged ${noReplyCount} invoices as no_reply`);
    check(replyStats.injected === 41, `all 41 sample replies injected (${replyStats.injected})`);
    check(
      replyStats.unmatched.length === 0,
      `every sample reply matched at least one invoice${replyStats.unmatched.length ? ` (unmatched: #${replyStats.unmatched.join(", #")})` : ""}`,
    );
    check(
      replyStats.needsReview.length === 0,
      `no reply needed human review${replyStats.needsReview.length ? ` (#${replyStats.needsReview.join(", #")})` : ""}`,
    );
  }

  // Promise-date path: #17 "Will be paid on 31st" (INV-117). If the resolved
  // promised date is still ahead of the current virtual time, jump the clock
  // past it and tick so the promise check fires.
  {
    let inv117 = await invoiceByNo("INV-117");
    if (inv117.attentionReason !== "promise_date_passed") {
      const [schedule] = await db
        .select()
        .from(promiseSchedule)
        .where(
          and(
            eq(promiseSchedule.invoiceId, inv117.id),
            eq(promiseSchedule.state, "active"),
          ),
        )
        .orderBy(asc(promiseSchedule.id))
        .limit(1);
      if (schedule) {
        const target = new Date(schedule.alertAt.getTime() + 3_600_000);
        const ff = await fastForwardTo(db, target, { realNow: NOW });
        info(
          `Fast-forwarded to ${formatTime(ff.virtualNow)} to pass INV-117's promised date (${schedule.promisedDate ?? "n/a"})`,
        );
        const tick = await runTick(db, { realNow: NOW });
        info(
          `Tick: ${tick.counts.promisesFlagged} promises flagged, ${tick.counts.silenceFlagged} silence flagged`,
        );
        inv117 = await invoiceByNo("INV-117");
      }
    }
    section("9. Promise-date path (#17, INV-117)");
    check(
      inv117.attentionReason === "promise_date_passed",
      "INV-117 (#17 \u201cWill be paid on 31st\u201d) is in the workspace as promise_date_passed once the promised date passes",
    );
  }

  section("10. Workspace after day 8 (before human actions)");
  await printWorkspace("All 41 replies processed:", NOW);

  // -------------------------------------------------------------------------
  // Human actions from the workspace
  // -------------------------------------------------------------------------
  async function act(
    invoiceNo: string,
    action: import("../lib/workspace/actions").WorkspaceActionType,
    note?: string,
  ) {
    const invoice = await invoiceByNo(invoiceNo);
    const result = await performWorkspaceAction(
      db,
      { invoiceId: invoice.id, action, note: note ?? null, user: "Demo operator" },
      { realNow: NOW },
    );
    info(
      `${invoiceNo} ${action}${note ? ` ("${note}")` : ""} \u2192 ${result.fromStatus} \u2192 ${result.toStatus}${result.toAttentionReason ? ` [${result.toAttentionReason}]` : ""}`,
    );
    return result;
  }

  section("11. Human workspace actions");

  // no_reply -> resume (exhausted chase): fresh final notice after 24h.
  await act("INV-137", "resume_no_reply");
  {
    const before = await outboundFor((await invoiceByNo("INV-137")).id);
    await runTick(db, { realNow: NOW });
    const afterImmediate = await outboundFor((await invoiceByNo("INV-137")).id);
    info(
      `INV-137 tick right after resume: ${afterImmediate.length - before.length} email(s) sent (fresh final notice waits 24h)`,
    );
    await advanceAndTick(DAY_SECONDS, "12. 24h after resume \u2014 fresh final notice");
    const afterReissue = await outboundFor((await invoiceByNo("INV-137")).id);
    const reissue = afterReissue[afterReissue.length - 1];
    check(
      afterReissue.length === before.length + 1 &&
        (reissue?.messageId ?? "").includes(".r2@"),
      "Resumed no-reply chase (INV-137) sent a fresh final notice with a new .r2 Message-ID in the same thread",
    );
  }

  // says_paid -> confirm payment received
  await act("INV-104", "confirm_says_paid");
  check((await invoiceByNo("INV-104")).status === "paid", "INV-104 (#5 says paid) confirmed \u2192 paid");

  // says_paid -> payment not received: resume chasing
  await act("INV-112", "not_received_says_paid");
  check(
    (await invoiceByNo("INV-112")).status === "chasing",
    "INV-112 (#12 says paid) marked not received \u2192 chasing resumed",
  );

  // dispute -> resolved: resume chasing
  await act("INV-106", "resolve_dispute");
  check(
    (await invoiceByNo("INV-106")).status === "chasing",
    "INV-106 (#7 dispute) resolved \u2192 chasing resumed",
  );

  // dispute -> close with note
  const disputeNote = "No GRN; customer shared the signed delivery challan after follow-up";
  await act("INV-116", "close_dispute", disputeNote);
  {
    const inv = await invoiceByNo("INV-116");
    check(
      inv.status === "closed" && inv.closedNote === disputeNote,
      "INV-116 (#16 dispute) closed with the operator's note",
    );
  }

  // promise_date_passed -> resume chasing
  await act("INV-117", "resume_promise_date_passed");
  check(
    (await invoiceByNo("INV-117")).status === "chasing",
    "INV-117 (promise date passed) resumed \u2192 chasing resumed",
  );

  // promise_date_passed -> close with note
  {
    const [candidate] = await db
      .select({ invoiceNo: invoices.invoiceNo })
      .from(invoices)
      .where(eq(invoices.attentionReason, "promise_date_passed"))
      .orderBy(asc(invoices.id));
    if (!candidate) {
      check(false, "a promise_date_passed invoice is available to close");
    } else {
      const note = "Customer confirmed the cheque is in transit; closing pending finance";
      await act(candidate.invoiceNo, "close_promise_date_passed", note);
      const inv = await invoiceByNo(candidate.invoiceNo);
      check(
        inv.status === "closed" && inv.closedNote === note,
        `${candidate.invoiceNo} (promise date passed) closed with a note`,
      );
    }
  }

  // no_reply -> close with note
  const noReplyNote = "Customer asked to stop emailing; closed and escalated to the account manager";
  await act("INV-142", "close_no_reply", noReplyNote);
  {
    const inv = await invoiceByNo("INV-142");
    check(
      inv.status === "closed" && inv.closedNote === noReplyNote,
      "INV-142 (no_reply, unsubscribe) closed with the operator's note",
    );
  }

  // Tick once so the resumes above send the remaining playbook steps.
  section("13. Tick after resumes");
  const resumeTick = await runTick(db, { realNow: NOW });
  info(
    `Tick: ${resumeTick.counts.emailsSent} emails sent (${resumeTick.emailsFailed.length} failed)`,
  );
  for (const invoiceNo of ["INV-112", "INV-106", "INV-117"]) {
    const inv = await invoiceByNo(invoiceNo);
    const sent = await outboundFor(inv.id);
    check(
      sent.length === 3,
      `${invoiceNo} resume delivered the remaining playbook steps (${sent.length} outbound emails total)`,
    );
  }

  // -------------------------------------------------------------------------
  // Final state
  // -------------------------------------------------------------------------
  section("14. Final workspace state");
  await printWorkspace("Demo complete:", NOW);
  {
    const classifications = [...replyStats.classifications.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([kind, n]) => `${kind} ${n}`)
      .join(", ");
    info(`Reply classifications (${replyStats.injected}): ${classifications}`);
  }

  // Leave the run at real-time speed so the populated workspace stays stable
  // for the reviewer; the Demo controls can speed it up again at any time.
  const slowed = await changeTimeScale(db, 1, { realNow: NOW });
  info(
    `Run speed set to 1\u00d7 at virtual ${formatTime(slowed.virtualNow)} so the final state stays stable until the next demo step`,
  );
}

try {
  await main();
} catch (error) {
  console.error(`\ndemo failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await getPool().end();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} Phase 8 check(s) failed:`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else if (!resetOnly) {
  console.log("\nAll Phase 8 checks passed. Open the workspace at /workspace to see the populated dashboard.");
}

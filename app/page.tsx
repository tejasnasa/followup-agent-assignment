import { after } from "next/server";
import { count, countDistinct, desc, eq } from "drizzle-orm";

import { RunControls } from "@/components/run-controls";
import { getDb } from "@/db";
import { activityLog, emailMessages, invoices, playbookSteps } from "@/db/schema";
import { DAY_MS, virtualNow as computeVirtualNow } from "@/lib/clock";
import { INVOICE_STATUSES, type InvoiceStatus } from "@/lib/domain";
import { getActiveRun } from "@/lib/scheduler/run";
import { runTick } from "@/lib/scheduler/tick";

export const dynamic = "force-dynamic";

interface ActivitySnapshot {
  id: number;
  virtualTs: string;
  actor: string;
  eventType: string;
  summary: string;
  reason: string;
  previewUrl: string | null;
}

interface Snapshot {
  invoiceCount: number;
  customerCount: number;
  statusCounts: Record<InvoiceStatus, number>;
  attentionCount: number;
  emailCount: number;
  activityCount: number;
  activeRun: {
    id: number;
    timeScale: number;
    startedAtReal: string;
    virtualNow: string;
    virtualDay: number;
  } | null;
  steps: { step: number; name: string; day: number; subject: string }[];
  recentActivity: ActivitySnapshot[];
}

function emptyStatusCounts(): Record<InvoiceStatus, number> {
  return Object.fromEntries(
    INVOICE_STATUSES.map((status) => [status, 0]),
  ) as Record<InvoiceStatus, number>;
}

async function loadSnapshot(): Promise<
  { ok: true; data: Snapshot } | { ok: false; error: string }
> {
  try {
    const db = getDb();
    const realNow = new Date();
    const [
      totalsRows,
      invoiceRows,
      steps,
      recentRows,
      outboundRows,
      activityRows,
      activeRun,
    ] = await Promise.all([
      db
        .select({
          invoiceCount: count(),
          customerCount: countDistinct(invoices.customerName),
        })
        .from(invoices),
      db
        .select({
          status: invoices.status,
          attentionReason: invoices.attentionReason,
        })
        .from(invoices),
      db
        .select({
          step: playbookSteps.step,
          name: playbookSteps.name,
          day: playbookSteps.day,
          subject: playbookSteps.subject,
        })
        .from(playbookSteps)
        .orderBy(playbookSteps.step),
      db
        .select({
          id: activityLog.id,
          virtualTs: activityLog.virtualTs,
          actor: activityLog.actor,
          eventType: activityLog.eventType,
          summary: activityLog.summary,
          reason: activityLog.reason,
          metadataJson: activityLog.metadataJson,
        })
        .from(activityLog)
        .orderBy(desc(activityLog.id))
        .limit(12),
      db
        .select({ value: count() })
        .from(emailMessages)
        .where(eq(emailMessages.direction, "out")),
      db.select({ value: count() }).from(activityLog),
      getActiveRun(db),
    ]);

    const totals = totalsRows[0];
    const statusCounts = emptyStatusCounts();
    let attentionCount = 0;
    for (const invoice of invoiceRows) {
      statusCounts[invoice.status] += 1;
      if (invoice.attentionReason !== null) attentionCount += 1;
    }

    let activeRunSnapshot: Snapshot["activeRun"] = null;
    if (activeRun) {
      const vNow = computeVirtualNow(activeRun, realNow);
      activeRunSnapshot = {
        id: activeRun.id,
        timeScale: activeRun.timeScale,
        startedAtReal: activeRun.startedAtReal.toISOString(),
        virtualNow: vNow.toISOString(),
        virtualDay:
          (vNow.getTime() - activeRun.startedAtReal.getTime()) / DAY_MS,
      };
    }

    return {
      ok: true,
      data: {
        invoiceCount: Number(totals?.invoiceCount ?? 0),
        customerCount: Number(totals?.customerCount ?? 0),
        statusCounts,
        attentionCount,
        emailCount: Number(outboundRows[0]?.value ?? 0),
        activityCount: Number(activityRows[0]?.value ?? 0),
        activeRun: activeRunSnapshot,
        steps,
        recentActivity: recentRows.map((row) => {
          const metadata =
            typeof row.metadataJson === "object" && row.metadataJson !== null
              ? (row.metadataJson as Record<string, unknown>)
              : {};
          const previewUrl =
            typeof metadata.previewUrl === "string" &&
            metadata.previewUrl.trim() !== ""
              ? metadata.previewUrl.trim()
              : null;
          return {
            id: row.id,
            virtualTs: row.virtualTs.toISOString(),
            actor: row.actor,
            eventType: row.eventType,
            summary: row.summary,
            reason: row.reason ?? "",
            previewUrl,
          };
        }),
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function formatTimestamp(iso: string): string {
  return iso.replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function realSecondsPerVirtualDay(timeScale: number): string {
  const seconds = 86_400 / timeScale;
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(1)}h`;
  if (seconds >= 60) return `${(seconds / 60).toFixed(1)}m`;
  return `${Number(seconds.toFixed(seconds < 1 ? 2 : 1))}s`;
}

function Stat({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="flex flex-col gap-1 border border-border bg-card p-4">
      <span className="text-xs font-medium tracking-widest text-muted-foreground uppercase">
        {label}
      </span>
      <span className="font-mono text-2xl font-semibold tabular-nums">{value}</span>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

function Info({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 border border-border bg-card p-4">
      <span className="text-xs font-medium tracking-widest text-muted-foreground uppercase">
        {label}
      </span>
      <span className="truncate font-mono text-sm font-medium" title={value}>
        {value}
      </span>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

export default async function Page() {
  const snapshot = await loadSnapshot();

  // Any visit to the workspace fires one scheduler pass after the response.
  after(async () => {
    try {
      await runTick(getDb());
    } catch (error) {
      console.error("Page-visit tick failed:", error);
    }
  });

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-6xl flex-col gap-10 px-6 py-12">
      <header className="flex flex-col gap-3">
        <div className="flex items-center gap-3 font-mono text-xs tracking-widest text-muted-foreground uppercase">
          <span className="inline-block size-2 bg-primary" />
          Follow-up Agent · Phase 3 outbound email
        </div>
        <h1 className="max-w-3xl text-3xl font-semibold tracking-tight text-balance">
          Virtual clock, idempotent tick and outbound mail are running.
        </h1>
        <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">
          The scheduler follows the playbook on a virtual clock. Outbound mail goes through a
          pluggable adapter: <code className="font-mono">sim</code> (default) records messages in
          the simulated outbox (<code className="font-mono">email_messages</code>); set{" "}
          <code className="font-mono">MAIL_TRANSPORT=smtp</code> to send real email with
          threading headers and transient-failure retries. IMAP reply ingestion, classification
          and the full workspace UI arrive in Phases 4–7.
        </p>
      </header>

      {snapshot.ok ? (
        <>
          <section aria-label="Run totals" className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <Stat
              label="Invoices"
              value={snapshot.data.invoiceCount}
              hint={`${snapshot.data.customerCount} customers · ${snapshot.data.statusCounts.new} new`}
            />
            <Stat
              label="Chasing"
              value={snapshot.data.statusCounts.chasing}
              hint={`${snapshot.data.statusCounts.promised} promised`}
            />
            <Stat
              label="Needs attention"
              value={snapshot.data.attentionCount}
              hint="handed over to workspace"
            />
            <Stat
              label="Emails sent"
              value={snapshot.data.emailCount}
              hint={`${snapshot.data.activityCount} activity entries`}
            />
          </section>

          <section className="flex flex-col gap-4" aria-label="Virtual clock and admin controls">
            <div className="flex items-baseline justify-between gap-4">
              <h2 className="text-sm font-medium tracking-wide uppercase">
                Virtual clock &amp; admin controls
              </h2>
              <span className="font-mono text-xs text-muted-foreground">
                POST /api/tick
              </span>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Info
                label="Active run"
                value={
                  snapshot.data.activeRun
                    ? `#${snapshot.data.activeRun.id} · active`
                    : "No active run"
                }
                hint={
                  snapshot.data.activeRun
                    ? `started ${formatTimestamp(snapshot.data.activeRun.startedAtReal)}`
                    : "New invoices wait as NEW until start"
                }
              />
              <Info
                label="Speed"
                value={
                  snapshot.data.activeRun
                    ? `${snapshot.data.activeRun.timeScale}×`
                    : "—"
                }
                hint={
                  snapshot.data.activeRun
                    ? `1 virtual day = ${realSecondsPerVirtualDay(snapshot.data.activeRun.timeScale)} real`
                    : "TIME_SCALE env default 2880×"
                }
              />
              <Info
                label="Virtual now"
                value={
                  snapshot.data.activeRun
                    ? formatTimestamp(snapshot.data.activeRun.virtualNow)
                    : "—"
                }
                hint="only Clock.nowVirtual() drives due work"
              />
              <Info
                label="Run day"
                value={
                  snapshot.data.activeRun
                    ? `Day ${snapshot.data.activeRun.virtualDay.toFixed(2)}`
                    : "—"
                }
                hint="steps due at days 0, 3 and 7"
              />
            </div>

            <RunControls activeRunId={snapshot.data.activeRun?.id ?? null} />

            <p className="text-xs leading-relaxed text-muted-foreground">
              Tick is serialized with a Postgres advisory lock and is idempotent. At 2880×
              (1 virtual day = 30s) an untouched 43-invoice run sends steps at real +0s, +90s
              and +210s, then flags <code className="font-mono">no_reply</code> after a 24h
              grace at +240s. If you fast-forward over day 3 or 7, the next tick catches up
              every overdue step. Resuming a chase sends the next unsent step immediately; if
              all steps were already sent, a fresh final notice goes out 24h later.
            </p>
          </section>

          <section className="flex flex-col gap-4" aria-label="Recent activity">
            <div className="flex items-baseline justify-between gap-4">
              <h2 className="text-sm font-medium tracking-wide uppercase">
                Activity · latest {snapshot.data.recentActivity.length}
              </h2>
              <span className="font-mono text-xs text-muted-foreground">
                {snapshot.data.activityCount} total
              </span>
            </div>
            {snapshot.data.recentActivity.length === 0 ? (
              <div className="border border-dashed border-border p-5 text-sm text-muted-foreground">
                No activity yet. Start a run, then tick (or wait for the heartbeat) to send
                day-0 reminders.
              </div>
            ) : (
              <div className="overflow-x-auto border border-border">
                <table className="w-full text-left text-sm">
                  <thead className="bg-muted text-xs tracking-wide text-muted-foreground uppercase">
                    <tr>
                      <th className="px-4 py-3 font-medium">Virtual time</th>
                      <th className="px-4 py-3 font-medium">Actor</th>
                      <th className="px-4 py-3 font-medium">Event</th>
                      <th className="px-4 py-3 font-medium">What happened · reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.data.recentActivity.map((entry) => (
                      <tr key={entry.id} className="border-t border-border align-top">
                        <td className="px-4 py-3 font-mono text-xs whitespace-nowrap text-muted-foreground">
                          {formatTimestamp(entry.virtualTs)}
                        </td>
                        <td className="px-4 py-3">
                          <span className="border border-border px-1.5 py-0.5 font-mono text-xs uppercase">
                            {entry.actor}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono text-xs whitespace-nowrap">
                          {entry.eventType}
                        </td>
                        <td className="px-4 py-3">
                          <p className="font-medium">{entry.summary}</p>
                          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                            {entry.reason}
                          </p>
                          {entry.previewUrl ? (
                            <a
                              href={entry.previewUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="mt-1 inline-block font-mono text-xs underline underline-offset-2"
                            >
                              Open Ethereal preview ↗
                            </a>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="flex flex-col gap-4">
            <div className="flex items-baseline justify-between gap-4">
              <h2 className="text-sm font-medium tracking-wide uppercase">Playbook loaded from data/</h2>
              <span className="font-mono text-xs text-muted-foreground">playbook.json</span>
            </div>
            <div className="overflow-x-auto border border-border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted text-xs tracking-wide text-muted-foreground uppercase">
                  <tr>
                    <th className="px-4 py-3 font-medium">Step</th>
                    <th className="px-4 py-3 font-medium">Day</th>
                    <th className="px-4 py-3 font-medium">Name</th>
                    <th className="px-4 py-3 font-medium">Subject</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.data.steps.map((step) => (
                    <tr key={step.step} className="border-t border-border">
                      <td className="px-4 py-3 font-mono tabular-nums">{step.step}</td>
                      <td className="px-4 py-3 font-mono tabular-nums">Day {step.day}</td>
                      <td className="px-4 py-3 font-medium">{step.name}</td>
                      <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                        {step.subject}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {snapshot.data.invoiceCount === 0 ? (
            <section className="border border-dashed border-border p-5 text-sm">
              <p className="font-medium">The database is migrated but empty.</p>
              <p className="mt-1 text-muted-foreground">
                Run <code className="font-mono">npm run db:seed</code> to load the 43 invoices
                and 3 playbook steps.
              </p>
            </section>
          ) : null}
        </>
      ) : (
        <section className="flex flex-col gap-3 border border-destructive/40 bg-destructive/5 p-5 text-sm">
          <p className="font-medium text-destructive">Database not ready</p>
          <p className="text-muted-foreground">{snapshot.error}</p>
          <pre className="w-fit bg-muted px-3 py-2 font-mono text-xs">
            {"npm run db:migrate && npm run db:seed"}
          </pre>
        </section>
      )}

      <footer className="mt-auto border-t border-border pt-5 text-xs leading-relaxed text-muted-foreground">
        This phase writes rendered playbook emails to the simulated outbox only — no SMTP
        connection yet. Until <code className="font-mono">TEST_INBOX</code> or{" "}
        <code className="font-mono">data/inboxes.csv</code> is configured, seed uses reserved{" "}
        <code className="font-mono">.invalid</code> addresses so nothing can reach
        example.com.
      </footer>
    </main>
  );
}

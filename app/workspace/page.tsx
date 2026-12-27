import Link from "next/link";
import { after } from "next/server";
import {
  FileText,
  History,
  Inbox,
  MessageSquare,
  ReceiptText,
  type LucideIcon,
} from "lucide-react";

import { ActivityView } from "@/components/workspace/activity-view";
import { AttentionView } from "@/components/workspace/attention-view";
import { DemoControls } from "@/components/workspace/demo-controls";
import { InboundView } from "@/components/workspace/inbound-view";
import { InvoicesView } from "@/components/workspace/invoices-view";
import { getDb } from "@/db";
import { classifyPendingReplies } from "@/lib/classify";
import { getInboundTransport, pollImapInbox } from "@/lib/inbound";
import { runTick } from "@/lib/scheduler/tick";
import {
  getWorkspaceDashboard,
  type WorkspaceDashboardData,
} from "@/lib/workspace/dashboard";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Receivables · Follow-up Agent",
  description:
    "Overdue invoices needing attention, all invoices, customer replies and activity.",
};

type WorkspaceView = "attention" | "invoices" | "activity" | "inbound";

function parseView(value: string | string[] | undefined): WorkspaceView {
  const raw = Array.isArray(value) ? value[0] : value;
  if (
    raw === "invoices" ||
    raw === "activity" ||
    raw === "inbound" ||
    raw === "attention"
  ) {
    return raw;
  }
  return "attention";
}

type MetricTone =
  | "attention"
  | "chasing"
  | "promised"
  | "disputed"
  | "confirm"
  | "done";

const METRIC_TONES: Record<
  MetricTone,
  { tile: string; bar: string; value: string }
> = {
  attention: {
    tile: "border-rose-200 bg-rose-50/70 dark:border-rose-900/60 dark:bg-rose-950/20",
    bar: "bg-rose-500",
    value: "text-rose-700 dark:text-rose-300",
  },
  chasing: {
    tile: "border-sky-200 bg-sky-50/70 dark:border-sky-900/60 dark:bg-sky-950/20",
    bar: "bg-sky-500",
    value: "text-sky-700 dark:text-sky-300",
  },
  promised: {
    tile: "border-violet-200 bg-violet-50/70 dark:border-violet-900/60 dark:bg-violet-950/20",
    bar: "bg-violet-500",
    value: "text-violet-700 dark:text-violet-300",
  },
  disputed: {
    tile: "border-amber-200 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/20",
    bar: "bg-amber-500",
    value: "text-amber-700 dark:text-amber-300",
  },
  confirm: {
    tile: "border-emerald-200 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/20",
    bar: "bg-emerald-500",
    value: "text-emerald-700 dark:text-emerald-300",
  },
  done: {
    tile: "border-teal-200 bg-teal-50/70 dark:border-teal-900/60 dark:bg-teal-950/20",
    bar: "bg-teal-500",
    value: "text-teal-700 dark:text-teal-300",
  },
};

function Metric({
  label,
  value,
  tone,
  highlight = false,
}: {
  label: string;
  value: number;
  tone: MetricTone;
  highlight?: boolean;
}) {
  const colors = METRIC_TONES[tone];
  return (
    <div
      className={`relative flex min-h-20 items-center justify-between gap-3 overflow-hidden border py-5 pr-4 pl-5 ${
        highlight && value > 0 ? colors.tile : "border-border bg-card"
      }`}
    >
      <span
        aria-hidden
        className={`absolute inset-y-0 left-0 w-1 ${
          highlight && value > 0 ? colors.bar : colors.bar + " opacity-60"
        }`}
      />
      <span className="text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <span
        className={`font-mono text-2xl leading-none font-semibold tabular-nums ${
          highlight && value > 0 ? colors.value : "text-foreground"
        }`}
      >
        {value}
      </span>
    </div>
  );
}

export default async function WorkspacePage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const view = parseView(params.view);

  let dashboard: WorkspaceDashboardData | null = null;
  let loadError: string | null = null;
  try {
    dashboard = await getWorkspaceDashboard(getDb());
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error);
  }

  // Any visit to the workspace fires one scheduler pass after the response;
  // with IMAP inbound enabled it also checks the inbox once, then classifies
  // a bounded batch of pending replies.
  after(async () => {
    try {
      const tick = await runTick(getDb());
      if (tick.status !== "busy") {
        try {
          if (getInboundTransport() === "imap") {
            await pollImapInbox(getDb());
          }
        } catch (error) {
          console.error("Workspace-visit IMAP poll failed:", error);
        }
        try {
          await classifyPendingReplies(getDb(), { limit: 5 });
        } catch (error) {
          console.error("Workspace-visit pending classification failed:", error);
        }
      }
    } catch (error) {
      console.error("Workspace-visit tick failed:", error);
    }
  });

  const tabs: {
    id: WorkspaceView;
    label: string;
    icon: LucideIcon;
    count: number | null;
  }[] = dashboard
    ? [
        {
          id: "attention",
          label: "Needs attention",
          icon: Inbox,
          count: dashboard.attentionCount,
        },
        {
          id: "invoices",
          label: "All invoices",
          icon: FileText,
          count: dashboard.invoiceCount,
        },
        {
          id: "inbound",
          label: "Inbound replies",
          icon: MessageSquare,
          count: dashboard.inboundCounts.total,
        },
        {
          id: "activity",
          label: "Activity",
          icon: History,
          count: dashboard.activityCount,
        },
      ]
    : [
        { id: "attention", label: "Needs attention", icon: Inbox, count: null },
        { id: "invoices", label: "All invoices", icon: FileText, count: null },
        {
          id: "inbound",
          label: "Inbound replies",
          icon: MessageSquare,
          count: null,
        },
        { id: "activity", label: "Activity", icon: History, count: null },
      ];

  return (
    <main className="relative isolate mx-auto flex min-h-svh w-full max-w-[1500px] flex-col gap-6 px-5 py-7 lg:px-8">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-72 bg-gradient-to-b from-indigo-100/70 via-violet-50/40 to-transparent dark:from-indigo-950/40 dark:via-violet-950/20"
      />
      <header className="flex flex-col gap-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-violet-600 text-white shadow-sm shadow-indigo-500/30">
              <ReceiptText className="size-5" aria-hidden />
            </span>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-semibold tracking-widest text-indigo-600 uppercase dark:text-indigo-400">
                Follow-up Agent
              </span>
              <h1 className="text-4xl font-semibold tracking-tight">
                Receivables
              </h1>
              <p className="text-sm text-muted-foreground">
                Overdue invoices, customer replies and what needs your
                attention.
              </p>
            </div>
          </div>
          {dashboard ? (
            <DemoControls
              activeRun={dashboard.activeRun}
              invoiceCount={dashboard.invoiceCount}
            />
          ) : null}
        </div>

        {dashboard ? (
          <section
            aria-label="Invoice status"
            className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-6"
          >
            <Metric
              label="Needs attention"
              value={dashboard.attentionCount}
              tone="attention"
              highlight
            />
            <Metric
              label="Chasing"
              value={dashboard.statusCounts.chasing}
              tone="chasing"
            />
            <Metric
              label="Promised"
              value={dashboard.statusCounts.promised}
              tone="promised"
            />
            <Metric
              label="Disputed"
              value={dashboard.statusCounts.disputed}
              tone="disputed"
            />
            <Metric
              label="Awaiting confirmation"
              value={dashboard.statusCounts.waiting_confirmation}
              tone="confirm"
            />
            <Metric
              label="Paid or closed"
              value={dashboard.statusCounts.paid + dashboard.statusCounts.closed}
              tone="done"
            />
          </section>
        ) : null}
      </header>

      <nav
        aria-label="Workspace views"
        className="flex flex-wrap items-center gap-1 border-b border-border"
      >
        {tabs.map((tab) => {
          const active = tab.id === view;
          const Icon = tab.icon;
          return (
            <Link
              key={tab.id}
              href={
                tab.id === "attention"
                  ? "/workspace"
                  : `/workspace?view=${tab.id}`
              }
              aria-current={active ? "page" : undefined}
              className={`-mb-px inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
                active
                  ? "border-foreground bg-foreground text-white dark:text-background"
                  : "border-transparent text-muted-foreground hover:border-border hover:text-foreground"
              }`}
            >
              <Icon className="size-4" aria-hidden />
              {tab.label}
              {tab.count !== null ? (
                <span
                  className={`inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 font-mono text-[11px] leading-none tabular-nums ${
                    active
                      ? tab.id === "attention" && tab.count > 0
                        ? "bg-rose-500 text-white"
                        : "bg-white text-foreground dark:bg-background dark:text-foreground"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {tab.count}
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>

      {dashboard ? (
        view === "attention" ? (
          <AttentionView
            items={dashboard.attentionItems}
            now={dashboard.now}
          />
        ) : view === "invoices" ? (
          <InvoicesView invoices={dashboard.invoices} />
        ) : view === "inbound" ? (
          <InboundView
            replies={dashboard.inboundReplies}
            counts={dashboard.inboundCounts}
          />
        ) : (
          <ActivityView
            entries={dashboard.activity}
            total={dashboard.activityCount}
          />
        )
      ) : (
        <section className="flex flex-col gap-3 border border-destructive/40 bg-destructive/5 p-5 text-sm">
          <p className="font-medium text-destructive">Database not ready</p>
          <p className="text-muted-foreground">{loadError}</p>
          <pre className="w-fit bg-muted px-3 py-2 font-mono text-xs">
            {"npm run db:migrate && npm run db:seed"}
          </pre>
        </section>
      )}
    </main>
  );
}

"use client";

import { useMemo, useState } from "react";

import { ActorBadge } from "@/components/workspace/badges";
import { useDemoDetails } from "@/hooks/use-demo-details";
import type { ActivityFeedItem } from "@/lib/workspace/dashboard";
import { formatUtcTimestamp } from "@/lib/workspace/format";

const EVENT_LABELS: Record<string, string> = {
  run_started: "Chasing started",
  email_sent: "Email sent",
  email_failed: "Email failed",
  reply_received: "Reply received",
  reply_classified: "Reply classified",
  status_changed: "Status changed",
  handed_over: "Needs attention",
  promise_date_passed: "Promise date passed",
  human_action: "Decision recorded",
};

function eventLabel(eventType: string): string {
  return EVENT_LABELS[eventType] ?? eventType.replaceAll("_", " ");
}

export function ActivityView({
  entries,
  total,
}: {
  entries: ActivityFeedItem[];
  total: number;
}) {
  const showDetails = useDemoDetails();
  const [query, setQuery] = useState("");
  const [invoiceFilter, setInvoiceFilter] = useState("all");
  const [customerFilter, setCustomerFilter] = useState("all");

  const invoiceOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string }>();
    for (const entry of entries) {
      if (entry.invoiceId === null || !entry.invoiceNo) continue;
      const value = String(entry.invoiceId);
      if (!map.has(value)) {
        map.set(value, {
          value,
          label: `${entry.invoiceNo} · ${entry.customerName ?? ""}`,
        });
      }
    }
    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [entries]);

  const customerOptions = useMemo(() => {
    const names = new Set<string>();
    for (const entry of entries) {
      if (entry.customerName) names.add(entry.customerName);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [entries]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (
        invoiceFilter !== "all" &&
        String(entry.invoiceId ?? "") !== invoiceFilter
      ) {
        return false;
      }
      if (customerFilter !== "all" && entry.customerName !== customerFilter) {
        return false;
      }
      if (needle === "") return true;
      return [
        entry.invoiceNo ?? "",
        entry.customerName ?? "",
        entry.actor,
        entry.eventType,
        eventLabel(entry.eventType),
        entry.summary,
        entry.reason,
      ]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [customerFilter, entries, invoiceFilter, query]);

  const hasFilters =
    query.trim() !== "" || invoiceFilter !== "all" || customerFilter !== "all";

  return (
    <section aria-label="Activity feed" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Activity</h2>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Everything that has happened on these invoices, newest first — who
            did it, what changed and why.
          </p>
        </div>
        <span className="font-mono text-xs text-muted-foreground">
          {filtered.length} shown · {entries.length} loaded · {total} total
        </span>
      </div>

      <div className="flex flex-col gap-3 border border-border bg-card p-4">
        <div className="grid gap-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_auto] md:items-end">
          <label className="flex flex-col gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Search
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Invoice, customer, event, reason…"
              className="h-8 w-full border border-input bg-background px-2.5 text-sm tracking-normal text-foreground normal-case outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            />
          </label>

          <label className="flex flex-col gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Invoice
            <select
              value={invoiceFilter}
              onChange={(event) => setInvoiceFilter(event.target.value)}
              className="h-8 w-full border border-input bg-background px-2 text-sm tracking-normal text-foreground normal-case outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <option value="all">All invoices</option>
              {invoiceOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Customer
            <select
              value={customerFilter}
              onChange={(event) => setCustomerFilter(event.target.value)}
              className="h-8 w-full border border-input bg-background px-2 text-sm tracking-normal text-foreground normal-case outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <option value="all">All customers</option>
              {customerOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>

          {hasFilters ? (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setInvoiceFilter("all");
                setCustomerFilter("all");
              }}
              className="h-8 border border-border px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              Clear filters
            </button>
          ) : (
            <span />
          )}
        </div>
        {total > entries.length ? (
          <p className="text-xs text-muted-foreground">
            Showing the latest {entries.length} entries; older entries are
            omitted from this view.
          </p>
        ) : null}
      </div>

      {filtered.length === 0 ? (
        <div className="border border-dashed border-border p-6 text-sm text-muted-foreground">
          {entries.length === 0
            ? "No activity yet."
            : "No activity entries match these filters."}
        </div>
      ) : (
        <div className="overflow-x-auto border border-border">
          <table
            className={`w-full text-left text-sm ${showDetails ? "min-w-[1080px]" : "min-w-[960px]"}`}
          >
            <thead className="bg-muted text-[11px] tracking-wider text-muted-foreground uppercase">
              <tr>
                <th className="px-4 py-3 font-medium">Time</th>
                {showDetails ? (
                  <th className="px-4 py-3 font-medium">Real time</th>
                ) : null}
                <th className="px-4 py-3 font-medium">By</th>
                <th className="px-4 py-3 font-medium">Event</th>
                <th className="px-4 py-3 font-medium">Invoice · customer</th>
                <th className="px-4 py-3 font-medium">What happened</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((entry) => (
                <tr
                  key={entry.id}
                  className="border-t border-border align-top transition-colors hover:bg-muted/40"
                >
                  <td className="px-4 py-3 font-mono text-[11px] whitespace-nowrap text-muted-foreground">
                    {formatUtcTimestamp(entry.virtualTs, {
                      seconds: showDetails,
                    })}
                  </td>
                  {showDetails ? (
                    <td className="px-4 py-3 font-mono text-[11px] whitespace-nowrap text-muted-foreground">
                      {formatUtcTimestamp(entry.realTs, { seconds: true })}
                    </td>
                  ) : null}
                  <td className="px-4 py-3">
                    <ActorBadge actor={entry.actor} />
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    <div className="text-xs font-medium">
                      {eventLabel(entry.eventType)}
                    </div>
                    {showDetails ? (
                      <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                        {entry.eventType}
                      </div>
                    ) : null}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    {entry.invoiceNo ? (
                      <>
                        <div className="font-mono text-xs font-semibold">
                          {entry.invoiceNo}
                        </div>
                        <div className="mt-0.5 text-[11px] text-muted-foreground">
                          {entry.customerName}
                        </div>
                      </>
                    ) : (
                      <span className="font-mono text-xs text-muted-foreground">
                        —
                      </span>
                    )}
                  </td>
                  <td className="max-w-xl px-4 py-3">
                    <p className="text-xs leading-relaxed font-medium">
                      {entry.summary}
                    </p>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      {entry.reason}
                    </p>
                    {showDetails && entry.previewUrl ? (
                      <a
                        href={entry.previewUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-1 inline-block font-mono text-[11px] underline underline-offset-2"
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
  );
}

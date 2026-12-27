"use client";

import { useMemo, useState } from "react";

import { StatusPill } from "@/components/workspace/badges";
import type { InvoiceStatus } from "@/lib/domain";
import {
  REASON_LABELS,
  STATUS_LABELS,
  STATUS_ORDER,
  formatCalendarDate,
  formatInr,
  formatUtcTimestamp,
} from "@/lib/workspace/format";
import type { InvoiceRowSnapshot } from "@/lib/workspace/dashboard";

type StatusFilter = "all" | InvoiceStatus;

function searchableText(invoice: InvoiceRowSnapshot): string {
  return [
    invoice.invoiceNo,
    invoice.customerName,
    invoice.contactName,
    invoice.contactEmail,
    STATUS_LABELS[invoice.status],
    invoice.attentionReason ? REASON_LABELS[invoice.attentionReason] : "",
  ]
    .join(" ")
    .toLowerCase();
}

export function InvoicesView({ invoices }: { invoices: InvoiceRowSnapshot[] }) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");

  const counts = useMemo(() => {
    const result: Record<StatusFilter, number> = {
      all: invoices.length,
      new: 0,
      chasing: 0,
      promised: 0,
      disputed: 0,
      waiting_confirmation: 0,
      paid: 0,
      closed: 0,
    };
    for (const invoice of invoices) result[invoice.status] += 1;
    return result;
  }, [invoices]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return invoices.filter((invoice) => {
      if (statusFilter !== "all" && invoice.status !== statusFilter) return false;
      if (needle === "") return true;
      return searchableText(invoice).includes(needle);
    });
  }, [invoices, query, statusFilter]);

  const filterChips: StatusFilter[] = ["all", ...STATUS_ORDER];
  const hasFilters = statusFilter !== "all" || query.trim() !== "";

  return (
    <section aria-label="All invoices" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">All invoices</h2>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            All {invoices.length} invoices with their status, next follow-up,
            current promise and latest activity.
          </p>
        </div>
        <span className="font-mono text-xs text-muted-foreground">
          {filtered.length} of {invoices.length} shown
        </span>
      </div>

      <div className="flex flex-col gap-4 border border-border bg-card p-4">
        <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
          <label className="flex w-full max-w-md flex-col gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Search
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Invoice no, customer, contact…"
              className="h-8 w-full border border-input bg-background px-2.5 text-sm tracking-normal text-foreground normal-case outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            />
          </label>
          {hasFilters ? (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setStatusFilter("all");
              }}
              className="h-8 border border-border px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              Clear filters
            </button>
          ) : null}
        </div>

        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label="Filter by status"
        >
          {filterChips.map((status) => {
            const active = statusFilter === status;
            const label = status === "all" ? "All" : STATUS_LABELS[status];
            return (
              <button
                key={status}
                type="button"
                aria-pressed={active}
                onClick={() => setStatusFilter(status)}
                className={`inline-flex items-center gap-1.5 border px-2 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {label}
                <span
                  className={`font-mono text-[10px] tabular-nums ${
                    active ? "opacity-80" : "opacity-70"
                  }`}
                >
                  {counts[status]}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="border border-dashed border-border p-6 text-sm text-muted-foreground">
          No invoices match these filters.
        </div>
      ) : (
        <div className="overflow-x-auto border border-border">
          <table className="w-full min-w-[1120px] text-left text-sm">
            <thead className="bg-muted text-[11px] tracking-wider text-muted-foreground uppercase">
              <tr>
                <th className="px-4 py-3 font-medium">Invoice</th>
                <th className="px-4 py-3 font-medium">Customer · contact</th>
                <th className="px-4 py-3 text-right font-medium">Amount</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Next follow-up</th>
                <th className="px-4 py-3 font-medium">Promise</th>
                <th className="px-4 py-3 font-medium">Last activity</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((invoice) => {
                const next = invoice.nextStep;
                return (
                  <tr
                    key={invoice.invoiceId}
                    className="border-t border-border align-top transition-colors hover:bg-muted/40"
                  >
                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="font-mono text-sm font-semibold">
                        {invoice.invoiceNo}
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                        Due {formatCalendarDate(invoice.dueDate)}
                      </div>
                      <div className="font-mono text-[11px] text-muted-foreground/80">
                        Issued {formatCalendarDate(invoice.invoiceDate)}
                      </div>
                    </td>
                    <td className="max-w-64 px-4 py-3">
                      <div className="font-medium">{invoice.customerName}</div>
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        {invoice.contactName}
                      </div>
                      <div className="font-mono text-[11px] break-all text-muted-foreground">
                        {invoice.contactEmail}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
                      {formatInr(invoice.amountInr)}
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill status={invoice.status} />
                      {invoice.attentionReason ? (
                        <div className="mt-1.5 max-w-40 text-[11px] leading-snug text-muted-foreground">
                          In workspace:{" "}
                          {REASON_LABELS[invoice.attentionReason]}
                        </div>
                      ) : null}
                      {invoice.closedNote ? (
                        <div
                          className="mt-1.5 max-w-44 text-[11px] leading-snug text-muted-foreground"
                          title={invoice.closedNote}
                        >
                          {invoice.closedNote}
                        </div>
                      ) : null}
                    </td>
                    <td className="max-w-64 px-4 py-3">
                      {next ? (
                        <>
                          <div className="text-xs font-medium">{next.label}</div>
                          <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                            {formatUtcTimestamp(next.dueAt)}
                          </div>
                          {next.overdue ? (
                            <span className="mt-1 inline-block border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 font-mono text-[10px] tracking-wide text-destructive uppercase">
                              Due now
                            </span>
                          ) : null}
                        </>
                      ) : invoice.attentionReason ? (
                        <span className="text-xs text-muted-foreground">
                          With you — waiting on a decision
                        </span>
                      ) : invoice.status === "new" ? (
                        <span className="text-xs text-muted-foreground">
                          Awaiting run start
                        </span>
                      ) : invoice.status === "paid" ? (
                        <span className="text-xs text-muted-foreground">
                          Paid — no further chase
                        </span>
                      ) : invoice.status === "closed" ? (
                        <span className="text-xs text-muted-foreground">
                          Closed — no further chase
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="max-w-52 px-4 py-3">
                      {invoice.promise ? (
                        <>
                          <div className="font-mono text-xs">
                            {invoice.promise.promisedDate
                              ? formatCalendarDate(invoice.promise.promisedDate)
                              : "No date given"}
                          </div>
                          <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                            {formatInr(invoice.promise.promisedAmountInr)}
                          </div>
                          {invoice.promise.state === "alerted" ? (
                            <div className="mt-1 font-mono text-[10px] tracking-wide text-destructive uppercase">
                              Date passed
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <span className="font-mono text-xs text-muted-foreground">
                          —
                        </span>
                      )}
                    </td>
                    <td className="max-w-72 px-4 py-3">
                      {invoice.lastActivity ? (
                        <>
                          <div className="text-xs leading-snug">
                            {invoice.lastActivity.summary}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-muted-foreground">
                            <span className="uppercase">
                              {invoice.lastActivity.eventType}
                            </span>
                            <span>
                              {formatUtcTimestamp(
                                invoice.lastActivity.virtualTs,
                                { compact: true },
                              )}
                            </span>
                          </div>
                          {invoice.lastActivity.reason ? (
                            <div
                              className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted-foreground"
                              title={invoice.lastActivity.reason}
                            >
                              {invoice.lastActivity.reason}
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

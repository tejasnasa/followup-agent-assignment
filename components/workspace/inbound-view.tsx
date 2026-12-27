"use client";

import { useMemo, useState } from "react";

import { useDemoDetails } from "@/hooks/use-demo-details";
import type {
  InboundReplyCounts,
  InboundReplyRow,
} from "@/lib/workspace/inbound";
import {
  formatCalendarDate,
  formatInr,
  formatUtcTimestamp,
} from "@/lib/workspace/format";

type InboundFilter = "all" | "needs_human" | "unmatched" | "needs_review" | "matched";

const CLASSIFICATION_LABELS: Record<string, string> = {
  promise_to_pay: "Promise to pay",
  dispute: "Dispute",
  paid: "Says paid",
  other: "Other",
};

function needsHuman(reply: InboundReplyRow): boolean {
  return (
    reply.matchStatus === "unmatched" ||
    reply.matchStatus === "needs_classifier" ||
    reply.classification?.needsReview === true
  );
}

function matchesFilter(reply: InboundReplyRow, filter: InboundFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "needs_human":
      return needsHuman(reply);
    case "unmatched":
      return reply.matchStatus === "unmatched";
    case "needs_review":
      return (
        reply.matchStatus === "needs_classifier" ||
        reply.classification?.needsReview === true
      );
    case "matched":
      return reply.matchStatus === "matched";
  }
}

const MATCH_LABELS: Record<string, string> = {
  matched: "Matched",
  needs_classifier: "Awaiting classification",
  unmatched: "Unmatched",
};

function matchLabel(status: string | null): string {
  return (status && MATCH_LABELS[status]) || "—";
}

function matchBadgeClass(status: string | null): string {
  if (status === "unmatched") {
    return "border-destructive/50 bg-destructive/10 text-destructive";
  }
  if (status === "needs_classifier") {
    return "border-amber-600/50 bg-amber-500/10 text-amber-900 dark:text-amber-200";
  }
  return "border-border bg-muted text-muted-foreground";
}

export function InboundView({
  replies,
  counts,
}: {
  replies: InboundReplyRow[];
  counts: InboundReplyCounts;
}) {
  const showDetails = useDemoDetails();
  const [filter, setFilter] = useState<InboundFilter>("all");
  const [query, setQuery] = useState("");

  const needsHumanCount = useMemo(
    () => replies.filter(needsHuman).length,
    [replies],
  );
  const needsReviewCount = useMemo(
    () =>
      replies.filter(
        (reply) =>
          reply.matchStatus === "needs_classifier" ||
          reply.classification?.needsReview === true,
      ).length,
    [replies],
  );

  const chips: { id: InboundFilter; label: string; count: number }[] = [
    { id: "all", label: "All", count: counts.total },
    { id: "needs_human", label: "Needs a human", count: needsHumanCount },
    { id: "unmatched", label: "Unmatched", count: counts.unmatched },
    { id: "needs_review", label: "Needs review", count: needsReviewCount },
    {
      id: "matched",
      label: "Matched",
      count: Math.max(0, counts.total - counts.unmatched - counts.needsClassifier),
    },
  ];

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return replies.filter((reply) => {
      if (!matchesFilter(reply, filter)) return false;
      if (needle === "") return true;
      return [
        reply.fromAddr,
        reply.subject,
        reply.body,
        reply.matchStatus ?? "",
        reply.matchBasis ?? "",
        reply.matchReason ?? "",
        reply.classification?.classification ?? "",
        reply.classification?.reasonText ?? "",
        ...reply.matches.flatMap((match) => [
          match.invoiceNo,
          match.customerName,
        ]),
      ]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [filter, query, replies]);

  return (
    <section aria-label="Inbound replies" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">
            Inbound replies
          </h2>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Customer replies, newest first — how each was matched to invoices
            and what it means. Unmatched or unclear replies stay here for a
            person to review.
          </p>
        </div>
        <span className="font-mono text-xs text-muted-foreground">
          {counts.total} received
          {needsHumanCount > 0 ? ` · ${needsHumanCount} need a human` : ""}
        </span>
      </div>

      <div className="flex flex-col gap-3 border border-border bg-card p-4">
        <label className="flex w-full max-w-md flex-col gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          Search
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Invoice, customer, sender, reply text…"
            className="h-8 w-full border border-input bg-background px-2.5 text-sm tracking-normal text-foreground normal-case outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
          />
        </label>
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label="Filter replies"
        >
          {chips.map((chip) => {
            const active = filter === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(chip.id)}
                className={`inline-flex items-center gap-1.5 border px-2 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {chip.label}
                <span
                  className={`font-mono text-[10px] tabular-nums ${
                    active ? "opacity-80" : "opacity-70"
                  }`}
                >
                  {chip.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="border border-dashed border-border p-6 text-sm leading-relaxed text-muted-foreground">
          {replies.length === 0 ? (
            showDetails ? (
              <>
                No replies yet. With{" "}
                <code className="font-mono">INBOUND_TRANSPORT=sim</code>, inject
                one via <code className="font-mono">POST /api/sim/reply</code>{" "}
                or <code className="font-mono">npm run sim:reply -- --sample 1</code>
                .
              </>
            ) : (
              "No customer replies yet."
            )
          ) : (
            "No inbound replies match these filters."
          )}
        </div>
      ) : (
        <div className="overflow-x-auto border border-border">
          <table className="w-full min-w-[1120px] text-left text-sm">
            <thead className="bg-muted text-[11px] tracking-wider text-muted-foreground uppercase">
              <tr>
                <th className="px-4 py-3 font-medium">Received</th>
                <th className="px-4 py-3 font-medium">From</th>
                <th className="px-4 py-3 font-medium">Reply</th>
                <th className="px-4 py-3 font-medium">Linked to</th>
                <th className="px-4 py-3 font-medium">Classification</th>
                <th className="px-4 py-3 font-medium">
                  Linked invoices · reason
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((reply) => {
                const flagged = needsHuman(reply);
                const analysis = reply.classification;
                return (
                  <tr
                    key={reply.id}
                    className={`border-t border-border align-top ${
                      reply.matchStatus === "unmatched"
                        ? "bg-destructive/5"
                        : analysis?.needsReview
                          ? "bg-amber-500/5"
                          : ""
                    }`}
                  >
                    <td className="px-4 py-3 font-mono text-[11px] whitespace-nowrap text-muted-foreground">
                      <div>
                        {formatUtcTimestamp(reply.receivedAt, {
                          seconds: showDetails,
                        })}
                      </div>
                      {showDetails ? (
                        <div className="mt-1">
                          {reply.source ?? "sim"}
                          {reply.uid !== null ? ` · UID ${reply.uid}` : ""}
                        </div>
                      ) : null}
                    </td>
                    <td className="max-w-48 px-4 py-3 font-mono text-xs break-all">
                      {reply.fromAddr}
                    </td>
                    <td className="max-w-96 px-4 py-3">
                      <p className="text-xs font-medium text-muted-foreground">
                        {reply.subject || "(no subject)"}
                      </p>
                      <p className="mt-1 text-xs leading-relaxed whitespace-pre-wrap">
                        {reply.body}
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-block border px-1.5 py-0.5 font-mono text-[11px] tracking-wide uppercase ${matchBadgeClass(reply.matchStatus)}`}
                      >
                        {matchLabel(reply.matchStatus)}
                      </span>
                      {showDetails ? (
                        <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                          {reply.matchStatus ?? "unknown"} ·{" "}
                          {reply.matchBasis || "no basis"}
                        </div>
                      ) : null}
                      {reply.matchReason ? (
                        <p className="mt-1 max-w-64 text-[11px] leading-snug text-muted-foreground">
                          {reply.matchReason}
                        </p>
                      ) : null}
                    </td>
                    <td className="max-w-80 px-4 py-3">
                      {analysis ? (
                        <>
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`inline-block border px-1.5 py-0.5 font-mono text-[11px] tracking-wide uppercase ${
                                analysis.needsReview
                                  ? "border-destructive/50 text-destructive"
                                  : "border-border"
                              }`}
                            >
                              {CLASSIFICATION_LABELS[analysis.classification] ??
                                analysis.classification}
                            </span>
                            {showDetails ? (
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {Math.round(analysis.confidence * 100)}%
                                confidence
                              </span>
                            ) : null}
                          </div>
                          {analysis.needsReview ? (
                            <div className="mt-1 text-[11px] text-destructive">
                              Needs human review
                              {showDetails ? ` (${analysis.fallback})` : ""}
                            </div>
                          ) : null}
                          {analysis.promisedDate || analysis.promisedDateRaw ? (
                            <div className="mt-1 font-mono text-[11px]">
                              {analysis.promisedDate ? (
                                <>
                                  promised{" "}
                                  {formatCalendarDate(analysis.promisedDate)}
                                  {analysis.promisedDateApproximate
                                    ? " (approx.)"
                                    : ""}
                                  {analysis.promisedDatePast ? " · PAST" : ""}
                                </>
                              ) : (
                                <>raw date: {analysis.promisedDateRaw}</>
                              )}
                              {analysis.promisedAmountInr !== null
                                ? ` · ${formatInr(analysis.promisedAmountInr)}`
                                : ""}
                            </div>
                          ) : null}
                          {analysis.paidClaimAmountInr !== null ? (
                            <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                              claims paid {formatInr(analysis.paidClaimAmountInr)}
                            </div>
                          ) : null}
                          {analysis.reasonText ? (
                            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                              {analysis.reasonText}
                            </p>
                          ) : null}
                          {showDetails && analysis.secondarySignals.length > 0 ? (
                            <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                              {analysis.secondarySignals.join(" · ")}
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          Awaiting classification
                        </span>
                      )}
                    </td>
                    <td className="max-w-80 px-4 py-3">
                      {reply.matches.length > 0 ? (
                        <ul className="space-y-0.5 font-mono text-[11px]">
                          {reply.matches.map((match) => (
                            <li
                              key={`${reply.id}-${match.role}-${match.invoiceNo}`}
                            >
                              {match.role === "candidate" ? (
                                <span className="uppercase">Possible · </span>
                              ) : null}
                              {match.invoiceNo} · {match.customerName}
                              {showDetails ? ` (${match.basis})` : ""}
                            </li>
                          ))}
                        </ul>
                      ) : flagged ? (
                        <p className="font-mono text-xs text-destructive">
                          Unmatched reply — needs a human
                        </p>
                      ) : (
                        <span className="font-mono text-xs text-muted-foreground">
                          —
                        </span>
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

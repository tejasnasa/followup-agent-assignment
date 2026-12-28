"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { performWorkspaceActionAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { ReasonBadge, StatusPill } from "@/components/workspace/badges";
import { useDemoDetails } from "@/hooks/use-demo-details";
import type { AttentionReason } from "@/lib/domain";
import {
  formatCalendarDate,
  formatElapsedCompact,
  formatInr,
  formatUtcTimestamp,
} from "@/lib/workspace/format";
import type { AttentionItem } from "@/lib/workspace/queries";
import type { WorkspaceActionType } from "@/lib/workspace/actions";

const OPERATOR_STORAGE_KEY = "followup-operator";
const DEFAULT_OPERATOR = "Workspace user";

interface CloseActionConfig {
  action: Extract<
    WorkspaceActionType,
    "close_dispute" | "close_promise_date_passed" | "close_no_reply"
  >;
  label: string;
}

function closeActionFor(reason: AttentionReason): CloseActionConfig {
  switch (reason) {
    case "dispute":
      return { action: "close_dispute", label: "Close dispute with note" };
    case "promise_date_passed":
      return {
        action: "close_promise_date_passed",
        label: "Close promise-date item",
      };
    case "no_reply":
      return { action: "close_no_reply", label: "Close no-reply item" };
    case "says_paid":
      // says_paid has confirm/not-received instead of a close action.
      return { action: "close_no_reply", label: "Close" };
  }
}

const REASON_ACCENT: Record<
  AttentionReason,
  { card: string; panel: string }
> = {
  says_paid: {
    card: "border-l-emerald-500",
    panel: "bg-emerald-50/50 dark:bg-emerald-950/15",
  },
  dispute: {
    card: "border-l-amber-500",
    panel: "bg-amber-50/50 dark:bg-amber-950/15",
  },
  promise_date_passed: {
    card: "border-l-violet-500",
    panel: "bg-violet-50/50 dark:bg-violet-950/15",
  },
  no_reply: {
    card: "border-l-rose-500",
    panel: "bg-rose-50/50 dark:bg-rose-950/15",
  },
};

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

export function AttentionView({
  items,
  now,
}: {
  items: AttentionItem[];
  now: string;
}) {
  const router = useRouter();
  const showDetails = useDemoDetails();
  const operatorInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [closingInvoiceId, setClosingInvoiceId] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<
    { kind: "ok" | "error"; message: string } | null
  >(null);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(OPERATOR_STORAGE_KEY);
      if (stored && stored.trim() !== "" && operatorInputRef.current) {
        operatorInputRef.current.value = stored;
      }
    } catch {
      // localStorage can be unavailable in locked-down browsers; keep default.
    }
  }, []);

  const rememberOperator = (value: string) => {
    try {
      window.localStorage.setItem(OPERATOR_STORAGE_KEY, value);
    } catch {
      // ignore storage failures
    }
  };

  const runAction = async (
    item: AttentionItem,
    action: WorkspaceActionType,
    actionNote?: string,
  ) => {
    const key = `${item.invoiceId}:${action}`;
    if (busy) return;
    setBusy(key);
    setFeedback(null);
    try {
      const operator =
        operatorInputRef.current?.value.trim() || DEFAULT_OPERATOR;
      const result = await performWorkspaceActionAction({
        invoiceId: item.invoiceId,
        action,
        note: actionNote ?? null,
        user: operator,
      });
      setFeedback({
        kind: "ok",
        message: `${result.invoiceNo}: ${result.summary}.`,
      });
      setClosingInvoiceId(null);
      setNote("");
      setNoteError(null);
      router.refresh();
    } catch (error) {
      setFeedback({
        kind: "error",
        message: `${item.invoiceNo}: ${errorMessage(error)}`,
      });
    } finally {
      setBusy(null);
    }
  };

  const openClose = (invoiceId: number) => {
    setClosingInvoiceId(invoiceId);
    setNote("");
    setNoteError(null);
  };

  const submitClose = (
    item: AttentionItem,
    action: CloseActionConfig["action"],
  ) => {
    const trimmed = note.trim();
    if (trimmed === "") {
      setNoteError("A closing note is required.");
      return;
    }
    setNoteError(null);
    void runAction(item, action, trimmed);
  };

  return (
    <section aria-label="Needs attention queue" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Needs attention</h2>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Invoices that need a decision from you, oldest first. Each card
            shows the customer&apos;s latest reply and a summary of it.
          </p>
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="font-medium tracking-wide uppercase">Acting as</span>
          <input
            ref={operatorInputRef}
            type="text"
            defaultValue={DEFAULT_OPERATOR}
            onChange={(event) => rememberOperator(event.target.value)}
            aria-label="Operator name recorded on human actions"
            className="h-8 w-44 border border-input bg-background px-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
          />
        </label>
      </div>

      <div
        role="status"
        aria-live="polite"
        className={
          feedback
            ? `border px-4 py-3 text-sm ${
                feedback.kind === "ok"
                  ? "border-emerald-600/40 bg-emerald-500/10 text-emerald-900 dark:text-emerald-100"
                  : "border-destructive/40 bg-destructive/10 text-destructive"
              }`
            : "sr-only"
        }
      >
        {feedback?.message}
      </div>

      {items.length === 0 ? (
        <div className="border border-dashed border-border p-6 text-sm leading-relaxed text-muted-foreground">
          <p className="font-medium text-foreground">You&apos;re all caught up.</p>
          <p className="mt-1">
            Invoices appear here when a customer disputes, says they&apos;ve
            paid, misses a promised date, or doesn&apos;t reply to a final notice.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {items.map((item) => {
            const isSaysPaid = item.attentionReason === "says_paid";
            const closeConfig = closeActionFor(item.attentionReason);
            const isClosing = closingInvoiceId === item.invoiceId;
            const reply = item.latestReply;
            const accent = REASON_ACCENT[item.attentionReason];
            return (
              <article
                key={item.invoiceId}
                aria-busy={busy !== null}
                className={`flex h-full flex-col overflow-hidden border border-l-4 border-border bg-card ${accent.card} @container`}
              >
                <div className="grid flex-1 gap-0 @2xl:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
                  <div
                    className={`flex flex-col gap-4 border-b border-border p-5 @2xl:border-r @2xl:border-b-0 ${accent.panel}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <ReasonBadge reason={item.attentionReason} />
                      <StatusPill status={item.status} />
                    </div>

                    <div>
                      <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
                        Invoice
                      </p>
                      <p className="font-mono text-lg font-semibold tracking-tight">
                        {item.invoiceNo}
                      </p>
                    </div>

                    <div>
                      <p className="font-medium">{item.customerName}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {item.contactName}
                      </p>
                      <p className="font-mono text-xs break-all text-muted-foreground">
                        {item.contactEmail}
                      </p>
                    </div>

                    <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-border pt-4 text-sm">
                      <div>
                        <dt className="text-[11px] tracking-wider text-muted-foreground uppercase">
                          Amount
                        </dt>
                        <dd className="mt-0.5 font-mono font-semibold tabular-nums">
                          {formatInr(item.amountInr)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] tracking-wider text-muted-foreground uppercase">
                          Due date
                        </dt>
                        <dd className="mt-0.5 font-mono text-xs">
                          {formatCalendarDate(item.dueDate)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] tracking-wider text-muted-foreground uppercase">
                          In queue
                        </dt>
                        <dd className="mt-0.5 font-mono text-xs font-medium">
                          {formatElapsedCompact(item.attachedAt, now)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] tracking-wider text-muted-foreground uppercase">
                          Handed over
                        </dt>
                        <dd
                          className="mt-0.5 font-mono text-[11px]"
                          title={item.attachedAt}
                        >
                          {formatUtcTimestamp(item.attachedAt, {
                            seconds: true,
                            compact: true,
                          })}
                        </dd>
                      </div>
                      {item.promise ? (
                        <>
                          <div>
                            <dt className="text-[11px] tracking-wider text-muted-foreground uppercase">
                              Promised date
                            </dt>
                            <dd className="mt-0.5 font-mono text-xs">
                              {item.promise.promisedDate
                                ? formatCalendarDate(item.promise.promisedDate)
                                : "No date given"}
                              {item.promise.promisedDate &&
                              reply?.promisedDateApproximate
                                ? " (approx.)"
                                : ""}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-[11px] tracking-wider text-muted-foreground uppercase">
                              Promised amount
                            </dt>
                            <dd className="mt-0.5 font-mono text-xs">
                              {formatInr(item.promise.promisedAmountInr)}
                            </dd>
                          </div>
                        </>
                      ) : null}
                    </dl>
                  </div>

                  <div className="flex flex-col gap-5 p-5">
                    <div>
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-xs font-semibold tracking-widest text-muted-foreground uppercase">
                          What the customer said
                        </h3>
                        {reply ? (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {formatUtcTimestamp(reply.receivedAt, {
                              seconds: true,
                              compact: true,
                            })}{" "}
                            · {reply.fromAddr}
                          </span>
                        ) : null}
                      </div>

                      {reply ? (
                        <>
                          {reply.subject ? (
                            <p className="mt-2 font-mono text-[11px] text-muted-foreground">
                              {reply.subject}
                            </p>
                          ) : null}
                          <blockquote className="mt-2 border-l-2 border-primary/60 bg-muted/50 px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap">
                            {reply.body}
                          </blockquote>
                          <div className="mt-2 grid gap-1 text-sm">
                            <p className="leading-relaxed">
                              <span className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                                Summary:{" "}
                              </span>
                              {reply.reasonText ??
                                "No summary was recorded for this reply."}
                            </p>
                            {showDetails ? (
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
                              {reply.classification ? (
                                <span>Classified: {reply.classification}</span>
                              ) : (
                                <span>Pending classification</span>
                              )}
                              {reply.confidence !== null ? (
                                <span>
                                  {Math.round(reply.confidence * 100)}% confidence
                                </span>
                              ) : null}
                              {reply.needsReview ? (
                                <span className="text-destructive">
                                  needs review ({reply.fallback})
                                </span>
                              ) : null}
                              {reply.paidClaimAmountInr !== null ? (
                                <span className="text-foreground">
                                  claimed paid: {formatInr(reply.paidClaimAmountInr)}
                                </span>
                              ) : null}
                              {reply.secondarySignals.length > 0 ? (
                                <span>
                                  signals: {reply.secondarySignals.join(" · ")}
                                </span>
                              ) : null}
                            </div>
                            ) : null}
                          </div>
                        </>
                      ) : (
                        <p className="mt-2 border border-dashed border-border p-3 text-sm text-muted-foreground">
                          No matched customer reply on record for this invoice.
                        </p>
                      )}
                    </div>

                    <div className="mt-auto border-t border-border pt-4">
                      <h3 className="text-xs font-semibold tracking-widest text-muted-foreground uppercase">
                        Action
                      </h3>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {isSaysPaid ? (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              onClick={() =>
                                void runAction(item, "confirm_says_paid")
                              }
                              disabled={busy !== null}
                            >
                              {busy === `${item.invoiceId}:confirm_says_paid`
                                ? "Confirming…"
                                : "Confirm payment received"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                void runAction(item, "not_received_says_paid")
                              }
                              disabled={busy !== null}
                            >
                              {busy === `${item.invoiceId}:not_received_says_paid`
                                ? "Resuming…"
                                : "Payment not received — resume chasing"}
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                void runAction(
                                  item,
                                  item.attentionReason === "dispute"
                                    ? "resolve_dispute"
                                    : item.attentionReason === "promise_date_passed"
                                      ? "resume_promise_date_passed"
                                      : "resume_no_reply",
                                )
                              }
                              disabled={busy !== null}
                            >
                              {item.attentionReason === "dispute"
                                ? "Dispute resolved — resume chasing"
                                : "Resume chasing"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => openClose(item.invoiceId)}
                              disabled={busy !== null}
                            >
                              {closeConfig.label}
                            </Button>
                          </>
                        )}
                      </div>

                      {!isSaysPaid && isClosing ? (
                        <form
                          className="mt-3 flex flex-col gap-2 border border-border bg-muted/40 p-3"
                          onSubmit={(event) => {
                            event.preventDefault();
                            submitClose(item, closeConfig.action);
                          }}
                        >
                          <label
                            htmlFor={`close-note-${item.invoiceId}`}
                            className="text-xs font-medium"
                          >
                            Closing note{" "}
                            <span className="text-destructive">(required)</span>
                          </label>
                          <textarea
                            id={`close-note-${item.invoiceId}`}
                            rows={2}
                            value={note}
                            onChange={(event) => {
                              setNote(event.target.value);
                              if (noteError) setNoteError(null);
                            }}
                            placeholder="Why is this invoice being closed?"
                            className="w-full border border-input bg-background px-2 py-1.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                          />
                          {noteError ? (
                            <p role="alert" className="text-xs text-destructive">
                              {noteError}
                            </p>
                          ) : null}
                          <div className="flex flex-wrap gap-2">
                            <Button
                              type="submit"
                              size="sm"
                              disabled={busy !== null}
                            >
                              {busy === `${item.invoiceId}:${closeConfig.action}`
                                ? "Closing…"
                                : "Confirm close"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setClosingInvoiceId(null);
                                setNote("");
                                setNoteError(null);
                              }}
                              disabled={busy !== null}
                            >
                              Cancel
                            </Button>
                          </div>
                        </form>
                      ) : null}
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

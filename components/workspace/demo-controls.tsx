"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { setDemoDetails, useDemoDetails } from "@/hooks/use-demo-details";
import { formatUtcTimestamp } from "@/lib/workspace/format";
import type { WorkspaceRunSnapshot } from "@/lib/workspace/dashboard";

type JsonObject = Record<string, unknown>;

async function postJson(url: string, body?: JsonObject): Promise<JsonObject> {
  const response = await fetch(url, {
    method: "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as JsonObject;
  if (!response.ok) {
    const error = data.error as { message?: unknown } | undefined;
    throw new Error(
      typeof error?.message === "string"
        ? error.message
        : `Request failed (${response.status})`,
    );
  }
  return data;
}

function isoAt(data: JsonObject, key: string): string {
  const value = data[key];
  return typeof value === "string" ? value : "";
}

function describeTick(data: JsonObject): string {
  if (data.status === "busy") return "another tick is running; skipped";
  if (data.status === "no_active_run") return "no active run";
  const counts = data.counts as
    | { emailsSent?: number; promisesFlagged?: number; silenceFlagged?: number }
    | undefined;
  const failed = Array.isArray(data.emailsFailed)
    ? data.emailsFailed.length
    : 0;
  const inbound = data.inbound as
    | {
        status?: string;
        ingested?: number;
        matched?: number;
        needsClassifier?: number;
        unmatched?: number;
        errors?: unknown[];
      }
    | undefined;
  const inboundText =
    inbound && inbound.status !== "disabled"
      ? inbound.status === "error"
        ? "; inbox poll error"
        : `; inbox: ${inbound.ingested ?? 0} new (${inbound.matched ?? 0} matched, ${inbound.needsClassifier ?? 0} need classifier, ${inbound.unmatched ?? 0} unmatched)${
            Array.isArray(inbound.errors) && inbound.errors.length > 0
              ? `, ${inbound.errors.length} inbox error(s)`
              : ""
          }`
      : "";
  return `${counts?.emailsSent ?? 0} email(s) sent${failed > 0 ? `, ${failed} failed (retried next tick)` : ""}, ${counts?.promisesFlagged ?? 0} promise alert(s), ${counts?.silenceFlagged ?? 0} no-reply flag(s)${inboundText}`;
}

function realSecondsPerVirtualDay(timeScale: number): string {
  const seconds = 86_400 / timeScale;
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(1)}h`;
  if (seconds >= 60) return `${(seconds / 60).toFixed(1)}m`;
  return `${Number(seconds.toFixed(seconds < 1 ? 2 : 1))}s`;
}

function DemoBody({
  activeRun,
  invoiceCount,
}: {
  activeRun: WorkspaceRunSnapshot | null;
  invoiceCount: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [target, setTarget] = useState("");
  const showDetails = useDemoDetails();
  const active = activeRun !== null;

  const run = async (label: string, work: () => Promise<string>) => {
    if (busy !== null) return;
    setBusy(label);
    setMessage(null);
    try {
      setMessage(await work());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
      router.refresh();
    }
  };

  const handleStart = () =>
    run("Starting", async () => {
      const start = await postJson("/api/admin/start");
      const tick = await postJson("/api/tick");
      const runInfo = start.run as { id?: number } | undefined;
      return `Run #${runInfo?.id ?? "?"} started — ${describeTick(tick)}.`;
    });

  const handleTick = () =>
    run("Ticking", async () => {
      const tick = await postJson("/api/tick");
      return `Tick complete — ${describeTick(tick)}.`;
    });

  const handleReset = () =>
    run("Resetting", async () => {
      const result = await postJson("/api/admin/reset");
      return `Reset complete — ${String(result.invoicesReset ?? 0)} invoices back to new, ${String(result.messagesDeleted ?? 0)} email(s) removed.`;
    });

  const handleSpeed = (timeScale: number) =>
    run("Changing speed", async () => {
      const result = await postJson("/api/admin/speed", { timeScale });
      return `Speed set to ${timeScale}×; clock at ${new Date(isoAt(result, "virtualNow")).toISOString()}.`;
    });

  const handleAdvance = (seconds: number, label: string) =>
    run("Fast-forwarding", async () => {
      const jump = await postJson("/api/admin/fast-forward", { seconds });
      const tick = await postJson("/api/tick");
      return `Advanced ${label} to ${new Date(isoAt(jump, "virtualNow")).toISOString()} — ${describeTick(tick)}.`;
    });

  const handleJumpTo = () =>
    run("Jumping", async () => {
      const parsed = new Date(target);
      if (Number.isNaN(parsed.getTime())) {
        throw new Error("Choose a valid target date and time first.");
      }
      const jump = await postJson("/api/admin/fast-forward", {
        to: parsed.toISOString(),
      });
      const tick = await postJson("/api/tick");
      setTarget("");
      return `Jumped to ${new Date(isoAt(jump, "virtualNow")).toISOString()} — ${describeTick(tick)}.`;
    });

  const disabled = busy !== null;

  return (
    <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-4 pb-6">
      <section className="border border-border bg-muted/30 p-4">
        <h3 className="text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
          Simulation clock
        </h3>
        {activeRun ? (
          <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
            <div className="col-span-2">
              <dt className="text-[11px] tracking-wider text-muted-foreground uppercase">
                Virtual now (UTC)
              </dt>
              <dd className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                {formatUtcTimestamp(activeRun.virtualNow, { seconds: true })}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] tracking-wider text-muted-foreground uppercase">
                Run day
              </dt>
              <dd className="mt-0.5 font-mono">
                Day {activeRun.virtualDay.toFixed(2)}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] tracking-wider text-muted-foreground uppercase">
                Speed
              </dt>
              <dd className="mt-0.5 font-mono">{activeRun.timeScale}×</dd>
            </div>
            <div className="col-span-2 font-mono text-[11px] text-muted-foreground">
              1 virtual day = {realSecondsPerVirtualDay(activeRun.timeScale)}{" "}
              real · started{" "}
              {formatUtcTimestamp(activeRun.startedAtReal, { compact: true })}
            </div>
          </dl>
        ) : (
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            No active run. Start one to move all {invoiceCount} invoices into
            chasing at virtual day 0. At 2880× a virtual day takes 30 seconds.
          </p>
        )}
      </section>

      <section className="flex flex-col gap-4">
        <h3 className="text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
          Run
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" onClick={handleStart} disabled={active || disabled}>
            {busy === "Starting" ? "Starting…" : "Start run"}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={handleTick}
            disabled={!active || disabled}
          >
            {busy === "Ticking" ? "Ticking…" : "Tick now"}
          </Button>
          <span className="flex-1" />
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={handleReset}
            disabled={disabled}
          >
            {busy === "Resetting" ? "Resetting…" : "Reset run"}
          </Button>
        </div>

        <fieldset className="flex flex-col gap-2" disabled={!active || disabled}>
          <legend className="mb-1 text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
            Speed
          </legend>
          <div className="flex flex-wrap gap-2">
            {(
              [
                [1, "Real time"],
                [60, "60×"],
                [2880, "2880× (day = 30s)"],
                [86_400, "86,400× (day = 1s)"],
              ] as const
            ).map(([scale, label]) => (
              <Button
                key={scale}
                type="button"
                size="sm"
                variant={
                  activeRun?.timeScale === scale ? "default" : "outline"
                }
                onClick={() => handleSpeed(scale)}
                disabled={!active || disabled}
              >
                {label}
              </Button>
            ))}
          </div>
        </fieldset>

        <fieldset className="flex flex-col gap-2" disabled={!active || disabled}>
          <legend className="mb-1 text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
            Fast-forward clock
          </legend>
          <div className="flex flex-wrap gap-2">
            {(
              [
                [3_600, "+1h"],
                [86_400, "+1d"],
                [3 * 86_400, "+3d"],
                [4 * 86_400, "+4d"],
              ] as const
            ).map(([seconds, label]) => (
              <Button
                key={label}
                type="button"
                size="sm"
                variant="outline"
                onClick={() => handleAdvance(seconds, label)}
                disabled={!active || disabled}
              >
                {label}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="datetime-local"
              aria-label="Target virtual time"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              disabled={!active || disabled}
              className="h-7 rounded-lg border border-input bg-background px-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleJumpTo}
              disabled={!active || disabled || target === ""}
            >
              Jump to time
            </Button>
          </div>
        </fieldset>

        <p
          role="status"
          aria-live="polite"
          className="min-h-5 font-mono text-[11px] leading-relaxed text-muted-foreground"
        >
          {busy
            ? `${busy}…`
            : (message ??
              (active
                ? "Ticks run on every page visit and every 10s while a run is active."
                : "Only the simulated clock triggers follow-ups."))}
        </p>
      </section>

      <section className="border-t border-border pt-4">
        <label className="flex items-start gap-3 text-sm">
          <input
            type="checkbox"
            checked={showDetails}
            onChange={(event) => setDemoDetails(event.target.checked)}
            className="mt-0.5 size-4 accent-primary"
          />
          <span>
            <span className="font-medium">Show technical details</span>
            <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
              Raw event codes, virtual and real timestamps, classifier
              confidence, signals and simulator hints in the workspace views.
            </span>
          </span>
        </label>
      </section>
    </div>
  );
}

/**
 * Demo controls live behind a sheet so the default workspace reads like the
 * product an AR team would use. The heartbeat still runs while a run is active
 * regardless of whether the sheet is open.
 */
export function DemoControls({
  activeRun,
  invoiceCount,
}: {
  activeRun: WorkspaceRunSnapshot | null;
  invoiceCount: number;
}) {
  const router = useRouter();
  const active = activeRun !== null;
  const [open, setOpen] = useState(false);
  const manualBusyRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let beating = false;
    const id = window.setInterval(async () => {
      if (beating || manualBusyRef.current) return;
      beating = true;
      try {
        const response = await fetch("/api/tick", { method: "POST" });
        if (response.ok && !cancelled) router.refresh();
      } catch {
        // Transient network errors are ignored; the next beat retries.
      } finally {
        beating = false;
      }
    }, 10_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [active, router]);

  const accelerated = activeRun !== null && activeRun.timeScale !== 1;

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {accelerated ? (
        <span
          className="inline-flex items-center gap-1.5 border border-amber-600/40 bg-amber-500/10 px-2 py-1 font-mono text-[11px] text-amber-900 dark:text-amber-200"
          title="Virtual clock is running faster than real time"
        >
          <span className="inline-block size-1.5 rounded-full bg-amber-600" />
          Demo clock · {activeRun.timeScale}× ·{" "}
          {formatUtcTimestamp(activeRun.virtualNow, { compact: true })}
        </span>
      ) : null}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger
          render={<Button variant="outline" size="sm" />}
        >
          Demo controls
        </SheetTrigger>
        <SheetContent side="right" className="w-full sm:max-w-lg">
          <SheetHeader className="pb-2">
            <SheetTitle>Demo controls</SheetTitle>
            <SheetDescription>
              Simulation clock, run trigger and time skips for walking through
              a full follow-up cycle in minutes.
            </SheetDescription>
          </SheetHeader>
          <DemoBody activeRun={activeRun} invoiceCount={invoiceCount} />
        </SheetContent>
      </Sheet>
    </div>
  );
}

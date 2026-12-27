"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";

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
  return `${counts?.emailsSent ?? 0} email(s) sent${failed > 0 ? `, ${failed} failed (step left unsent for retry)` : ""}, ${counts?.promisesFlagged ?? 0} promise alert(s), ${counts?.silenceFlagged ?? 0} no-reply flag(s)${inboundText}`;
}

function isoAt(data: JsonObject, key: string): string {
  const value = data[key];
  return typeof value === "string" ? value : "";
}

export function RunControls({ activeRunId }: { activeRunId: number | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [target, setTarget] = useState("");
  const manualBusyRef = useRef(false);
  const active = activeRunId !== null;

  const run = async (label: string, work: () => Promise<string>) => {
    if (manualBusyRef.current) return;
    manualBusyRef.current = true;
    setBusy(label);
    setMessage(null);
    try {
      const result = await work();
      setMessage(result);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      manualBusyRef.current = false;
      setBusy(null);
      router.refresh();
    }
  };

  // Heartbeat while a run is active: tick every 10s (the page-visit `after()`
  // tick also runs, and the advisory lock keeps them from duplicating work).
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

  const handleStart = () =>
    run("Starting run", async () => {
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
      return `Reset complete — ${String(result.invoicesReset ?? 0)} invoices back to NEW, ${String(result.messagesDeleted ?? 0)} email(s) removed.`;
    });

  const handleSpeed = (timeScale: number) =>
    run("Changing speed", async () => {
      const result = await postJson("/api/admin/speed", { timeScale });
      return `Speed set to ${timeScale}×; virtual clock held at ${new Date(isoAt(result, "virtualNow")).toISOString()}.`;
    });

  const handleAdvance = (seconds: number, label: string) =>
    run("Fast-forwarding", async () => {
      const jump = await postJson("/api/admin/fast-forward", { seconds });
      const tick = await postJson("/api/tick");
      return `Fast-forwarded ${label} to ${new Date(isoAt(jump, "virtualNow")).toISOString()} — ${describeTick(tick)}.`;
    });

  const handleJumpTo = () =>
    run("Jumping to time", async () => {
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

  return (
    <div className="flex flex-col gap-5 border border-border bg-card p-5">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          onClick={handleStart}
          disabled={active || busy !== null}
        >
          {busy === "Starting run" ? "Starting…" : "Start run"}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={handleTick}
          disabled={!active || busy !== null}
        >
          {busy === "Ticking" ? "Ticking…" : "Tick now"}
        </Button>
        <span className="flex-1" />
        <Button
          type="button"
          variant="destructive"
          onClick={handleReset}
          disabled={busy !== null}
        >
          {busy === "Resetting" ? "Resetting…" : "Reset run"}
        </Button>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <fieldset className="flex flex-col gap-2" disabled={!active || busy !== null}>
          <legend className="mb-1 text-xs font-medium tracking-widest text-muted-foreground uppercase">
            Speed (TIME_SCALE)
          </legend>
          <div className="flex flex-wrap gap-2">
            {(
              [
                [1, "1× real time"],
                [60, "60×"],
                [2880, "2880× (day = 30s)"],
                [86_400, "86,400× (day = 1s)"],
              ] as const
            ).map(([scale, label]) => (
              <Button
                key={scale}
                type="button"
                size="sm"
                variant="outline"
                onClick={() => handleSpeed(scale)}
                disabled={!active || busy !== null}
              >
                {label}
              </Button>
            ))}
          </div>
        </fieldset>

        <fieldset className="flex flex-col gap-2" disabled={!active || busy !== null}>
          <legend className="mb-1 text-xs font-medium tracking-widest text-muted-foreground uppercase">
            Fast-forward virtual time
          </legend>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => handleAdvance(3_600, "+1h")}
              disabled={!active || busy !== null}
            >
              +1h
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => handleAdvance(86_400, "+1d")}
              disabled={!active || busy !== null}
            >
              +1d
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => handleAdvance(3 * 86_400, "+3d")}
              disabled={!active || busy !== null}
            >
              +3d
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => handleAdvance(4 * 86_400, "+4d")}
              disabled={!active || busy !== null}
            >
              +4d
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="datetime-local"
              aria-label="Target virtual time"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              disabled={!active || busy !== null}
              className="h-7 rounded-lg border border-input bg-background px-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleJumpTo}
              disabled={!active || busy !== null || target === ""}
            >
              Jump to time
            </Button>
          </div>
        </fieldset>
      </div>

      <p
        role="status"
        aria-live="polite"
        className="min-h-5 font-mono text-xs leading-relaxed text-muted-foreground"
      >
        {busy
          ? `${busy}…`
          : (message ??
            (active
              ? "Heartbeat ticks every 10s while this page is open. Demo: +3d, +4d, +1d."
              : "Start a run to schedule day-0 reminders. Page visits and the 10s heartbeat tick automatically."))}
      </p>
    </div>
  );
}

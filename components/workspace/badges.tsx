import type { AttentionReason, InvoiceStatus } from "@/lib/domain";
import {
  REASON_LABELS,
  REASON_STYLES,
  STATUS_LABELS,
  STATUS_STYLES,
} from "@/lib/workspace/format";

export function StatusPill({
  status,
  className = "",
}: {
  status: InvoiceStatus;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center border px-1.5 py-0.5 text-[11px] font-medium tracking-wide uppercase ${STATUS_STYLES[status]} ${className}`}
    >
      {STATUS_LABELS[status]}
    </span>
  );
}

export function ReasonBadge({
  reason,
  className = "",
}: {
  reason: AttentionReason;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center border px-2 py-0.5 text-xs font-semibold tracking-wide uppercase ${REASON_STYLES[reason]} ${className}`}
    >
      {REASON_LABELS[reason]}
    </span>
  );
}

const ACTOR_STYLES: Record<string, string> = {
  agent:
    "border-sky-600/40 bg-sky-500/10 text-sky-800 dark:text-sky-200",
  human:
    "border-violet-600/40 bg-violet-500/10 text-violet-800 dark:text-violet-200",
  system: "border-border bg-muted text-muted-foreground",
};

export function ActorBadge({ actor }: { actor: string }) {
  return (
    <span
      className={`inline-flex items-center border px-1.5 py-0.5 font-mono text-[11px] tracking-wide uppercase ${
        ACTOR_STYLES[actor] ?? ACTOR_STYLES.system
      }`}
    >
      {actor}
    </span>
  );
}

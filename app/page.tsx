import { count, countDistinct, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { invoices, playbookSteps } from "@/db/schema";

export const dynamic = "force-dynamic";

interface Snapshot {
  invoiceCount: number;
  customerCount: number;
  newCount: number;
  steps: { step: number; name: string; day: number; subject: string }[];
}

async function loadSnapshot(): Promise<{ ok: true; data: Snapshot } | { ok: false; error: string }> {
  try {
    const db = getDb();
    const [totals] = await db
      .select({
        invoiceCount: count(),
        customerCount: countDistinct(invoices.customerName),
      })
      .from(invoices);
    const [fresh] = await db
      .select({ newCount: count() })
      .from(invoices)
      .where(eq(invoices.status, "new"));
    const steps = await db
      .select({
        step: playbookSteps.step,
        name: playbookSteps.name,
        day: playbookSteps.day,
        subject: playbookSteps.subject,
      })
      .from(playbookSteps)
      .orderBy(playbookSteps.step);

    return {
      ok: true,
      data: {
        invoiceCount: totals?.invoiceCount ?? 0,
        customerCount: totals?.customerCount ?? 0,
        newCount: fresh?.newCount ?? 0,
        steps,
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex flex-col gap-1 border border-border bg-card p-5">
      <span className="text-xs font-medium tracking-widest text-muted-foreground uppercase">
        {label}
      </span>
      <span className="font-mono text-3xl font-semibold tabular-nums">{value}</span>
    </div>
  );
}

export default async function Page() {
  const snapshot = await loadSnapshot();

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-5xl flex-col gap-10 px-6 py-12">
      <header className="flex flex-col gap-3">
        <div className="flex items-center gap-3 font-mono text-xs tracking-widest text-muted-foreground uppercase">
          <span className="inline-block size-2 bg-primary" />
          Follow-up Agent · Phase 1 foundation
        </div>
        <h1 className="max-w-2xl text-3xl font-semibold tracking-tight text-balance">
          Data model, migrations and seed are in place.
        </h1>
        <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
          This page is a readiness check for the seeded database. The scheduler, email
          transport, reply classifier and workspace views land in the next phases.
        </p>
      </header>

      {snapshot.ok ? (
        <>
          <section aria-label="Seeded totals" className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Stat label="Invoices" value={snapshot.data.invoiceCount} />
            <Stat label="Customers" value={snapshot.data.customerCount} />
            <Stat label="Playbook steps" value={snapshot.data.steps.length} />
            <Stat label="Starting as NEW" value={snapshot.data.newCount} />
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
        Seed replaces every placeholder address with a test inbox. Until{" "}
        <code className="font-mono">TEST_INBOX</code> or{" "}
        <code className="font-mono">data/inboxes.csv</code> is configured, addresses use the
        reserved <code className="font-mono">.invalid</code> domain — nothing is sent to
        example.com, and no email is sent at all yet.
      </footer>
    </main>
  );
}

// The band governing each account a machine can dispatch against: the stored
// readings, the windows in force, and the evaluator in `bands.ts`. Shared by
// every operation that answers a machine with its bands.
import type { ServiceContext } from "../service/context";
import { effectiveBudgetWindows } from "../settings/overrides";
import {
  DEFAULT_USAGE_READING,
  type BudgetWindows,
  type UsageReadingKey,
} from "../settings/budget-windows";
import { decideBand, type BandDecision } from "./bands";
import { resolveReading } from "./reading";

interface AccountRow {
  readonly id: string;
  readonly usage5h: unknown;
  readonly usageWeekly: unknown;
  readonly usageAt: Date | null;
  readonly usage5hAt: Date | null;
  readonly usageWeeklyAt: Date | null;
  readonly usage5hResetsAt: Date | null;
  readonly usageWeeklyResetsAt: Date | null;
  readonly budgetWindows: unknown;
}

/**
 * How far into each window the account is, worked out from the stored reset
 * times. A caller's own figure wins. A reset time that has passed says nothing
 * about the window now running, so it yields none.
 */
function elapsedFromResets(
  windows: BudgetWindows,
  resets: Readonly<Record<UsageReadingKey, Date | null>>,
  given: Readonly<Record<string, number>>,
  now: Date,
): Record<string, number> {
  const elapsed: Record<string, number> = { ...given };
  for (const [name, window] of Object.entries(windows)) {
    if (elapsed[name] !== undefined) continue;
    const resetsAt = resets[window.reads ?? DEFAULT_USAGE_READING];
    if (resetsAt === null) continue;
    const remaining = (resetsAt.getTime() - now.getTime()) / 3_600_000;
    if (remaining <= 0) continue;
    elapsed[name] = Math.max(0, window.lengthHours - remaining);
  }
  return elapsed;
}

/**
 * The bands for this machine's accounts, keyed by account id.
 *
 * A stored account override that fails validation falls back to the global
 * value and does not fail the call (§17.3).
 */
export async function bandsForMachine(
  ctx: ServiceContext,
  machine: string,
  elapsedHours: Readonly<Record<string, number>> = {},
): Promise<Record<string, BandDecision>> {
  const rows = await ctx.db.$queryRawUnsafe<AccountRow[]>(
    `SELECT a."id",
            a."usage5h",
            a."usageWeekly",
            a."usageAt",
            a."usage5hAt",
            a."usageWeeklyAt",
            a."usage5hResetsAt",
            a."usageWeeklyResetsAt",
            a."budget_windows" AS "budgetWindows"
       FROM "Account" a
       JOIN "MachineAccount" ma ON ma."accountId" = a."id"
      WHERE ma."machineName" = $1
      ORDER BY a."id" ASC`,
    machine,
  );

  const staleAfter = ctx.settings.values["budget.reading_stale_after_seconds"];
  const budgetEnabled = ctx.settings.values["budget.enabled"];
  const now = new Date();
  const read = (value: unknown, takenAt: Date | null) =>
    resolveReading({ value: value as string | number | null, takenAt }, now, staleAfter);

  const bands: Record<string, BandDecision> = {};
  for (const row of rows) {
    // Both figures are resolved, and each window bands against the one it
    // declares it reads. They share `usageAt`, the time of the latest snapshot.
    const readings = {
      usage5h: read(row.usage5h, row.usageAt),
      usageWeekly: read(row.usageWeekly, row.usageAt),
    };
    const resets = { usage5h: row.usage5hResetsAt, usageWeekly: row.usageWeeklyResetsAt };
    // Surplus asks more of a figure than banding does: it must itself be
    // recent, and its window must not have reset since.
    const own = { usage5h: row.usage5hAt, usageWeekly: row.usageWeeklyAt };
    const noSurplus = new Set<UsageReadingKey>();
    for (const key of ["usage5h", "usageWeekly"] as const) {
      const reset = resets[key];
      const passed = reset !== null && reset.getTime() <= now.getTime();
      if (passed || read(row[key], own[key]).status !== "fresh") noSurplus.add(key);
    }
    const { windows } = effectiveBudgetWindows(row.budgetWindows, ctx.settings);
    bands[row.id] = decideBand(
      {
        windows,
        readings,
        elapsedHours: elapsedFromResets(windows, resets, elapsedHours, now),
        noSurplus,
      },
      budgetEnabled,
    );
  }
  return bands;
}

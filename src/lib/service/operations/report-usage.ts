// `report_usage` — `POST /usage`. An app that can see its own plan usage
// reports it directly, with each window's reset time where it knows it, and is
// told the band each of its accounts is now in. The reading goes through the
// same promotion path as the hook's and the poll's (`budget/promote.ts`).
import { z } from "zod";
import { defineOperation } from "../operation";
import type { ServiceContext } from "../context";
import { resolveMachine } from "../machine-identity";
import { usageFigure } from "./poll";
import { promoteUsage } from "@/lib/budget/promote";
import { bandsForMachine } from "@/lib/budget/account-bands";
import type { BandDecision } from "@/lib/budget/bands";

/** Clock skew allowed. A time further ahead would block every later reading. */
const MAX_AHEAD_MS = 5 * 60 * 1000;

// Dates as ISO strings only: coercion reads `null` or unix seconds as 1970, which
// would be stored over a good reading.
const isoTime = z
  .string()
  .datetime({ offset: true })
  .transform((at) => new Date(at));
/** Many clients send `null` for a value they do not know. */
const resetTime = isoTime.nullish().transform((at) => at ?? undefined);

const inputSchema = z
  .object({
    machine: z.string().min(1),
    usage5h: usageFigure.optional(),
    usageWeekly: usageFigure.optional(),
    takenAt: isoTime.refine(
      (at) => at.getTime() <= Date.now() + MAX_AHEAD_MS,
      "takenAt is in the future",
    ),
    resetsAt5h: resetTime,
    resetsAtWeekly: resetTime,
  })
  .strict();

export type ReportUsageInput = z.infer<typeof inputSchema>;

export interface ReportUsageOutput {
  readonly machine: string;
  readonly overrodeMachine: string | null;
  readonly usage: { readonly status: string; readonly accountIds?: readonly string[] };
  readonly bands: Readonly<Record<string, BandDecision>>;
}

// Stryker disable all : module-level operation metadata, read at import.
export const reportUsage = defineOperation({
  name: "report_usage",
  kind: "write",
  summary:
    "An app reports how much of the 5-hour and weekly plan windows is used, and is told which " +
    "budget band each of its machine's accounts is in.",
  // Stryker restore all
  input: inputSchema,
  contract: {
    rules: [
      {
        fields: ["usage5h", "usageWeekly", "takenAt"],
        rule:
          "Figures are percent of the window used. A reading no newer than the stored one is " +
          "not written (usage.status is superseded), and takenAt may be at most five minutes " +
          "ahead of the server.",
      },
      {
        fields: ["resetsAt5h", "resetsAtWeekly"],
        rule:
          "When the window resets. It is stored beside its figure, and places the account " +
          "within the matching window. Without it, and with none stored, that window is not banded.",
      },
    ],
    example: {
      machine: "desktop",
      usage5h: 41.5,
      usageWeekly: 62,
      takenAt: "2026-08-31T12:00:00.000Z",
      resetsAt5h: "2026-08-31T14:00:00.000Z",
      resetsAtWeekly: "2026-09-04T09:00:00.000Z",
    },
  },
  async handler(ctx: ServiceContext, input: ReportUsageInput): Promise<ReportUsageOutput> {
    const resolved = resolveMachine(ctx.caller, input.machine);
    const promotion = await promoteUsage(ctx.db, resolved.machine, input);
    return {
      machine: resolved.machine,
      overrodeMachine: resolved.overrode,
      usage:
        promotion.status === "written"
          ? { status: promotion.status, accountIds: promotion.accountIds }
          : { status: promotion.status },
      bands: await bandsForMachine(ctx, resolved.machine),
    };
  },
});

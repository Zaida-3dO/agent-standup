// `standup usage report` — the command-line door to `report_usage`.
import { malformed } from "./envelope";
import { stringFlag, type ParsedArgs } from "./args";
import type { CommandSpec, InputResult } from "./commands";

/** Flag as typed → operation field. */
const FIELDS = {
  machine: "machine",
  "usage-5h": "usage5h",
  "usage-weekly": "usageWeekly",
  "taken-at": "takenAt",
  "resets-at-5h": "resetsAt5h",
  "resets-at-weekly": "resetsAtWeekly",
} as const;

/** Figures are converted here because a flag is a string, and may be fractional. */
function buildReportInput(_rest: readonly string[], flags: ParsedArgs["flags"]): InputResult {
  const input: Record<string, unknown> = {};
  for (const [flag, field] of Object.entries(FIELDS)) {
    const read = stringFlag(flags, flag);
    if (!read.ok) return read;
    if (read.value === undefined) continue;
    if (field !== "usage5h" && field !== "usageWeekly") {
      input[field] = read.value;
      continue;
    }
    const figure = read.value.trim() === "" ? Number.NaN : Number(read.value);
    if (!Number.isFinite(figure)) {
      return { ok: false, envelope: malformed(`--${flag} must be a number.`, [flag]) };
    }
    input[field] = figure;
  }
  return { ok: true, input };
}

export const USAGE_COMMANDS: readonly CommandSpec[] = Object.freeze([
  {
    noun: "usage",
    verb: "report",
    operation: "report_usage",
    summary:
      "Report plan usage: --machine, --taken-at, --usage-5h, --usage-weekly (percent), and --resets-at-5h, --resets-at-weekly where known.",
    buildInput: buildReportInput,
  },
]);

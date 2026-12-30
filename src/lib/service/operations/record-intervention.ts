// `record_intervention` — persisting a firing so it can be rated later.
//
// The write behind `src/lib/interventions/capture.ts`. One call carries
// every finding from one decision, because they share a call and a session
// and a round trip per finding on the highest-volume path in the system
// would be a cost the loop cannot justify.
//
// ── Why this is a separate operation from `hook_decision` ──────────────
//
// `hook_decision` is declared `kind: "read"`, and that declaration is load
// bearing rather than descriptive: the runtime opens a transaction per call
// and the kind is what a reader relies on when reasoning about which paths
// write. Making the busiest read in the system into a write, so that it
// could record its own findings, would change that contract for every
// caller — including the overwhelming majority of calls, which trigger
// nothing and would then be opening a write transaction to record nothing.
//
// Keeping it separate also keeps the recording **optional**. A hook that
// cannot reach this operation still gets its decision; it loses the
// evidence loop, not the guard. That is the correct direction of failure —
// the same fail-open posture the hook path already takes, applied to
// something even less critical than the decision itself.
//
// ── Returned ids are the survey's only handle ──────────────────────────
//
// Each row's id comes back, because the session-end survey attributes an
// answer to a firing by id. A recording call that returned nothing would
// leave the survey unable to say *which* firing a 1 was about, and the
// entry-level aggregate is built from exactly those attributions.

import { z } from "zod";
import { defineOperation } from "../operation";
import type { ServiceContext } from "../context";
import {
  INTERVENTION_OUTCOMES,
  MAX_CAPTURED_COMMAND,
  MAX_CAPTURED_MESSAGE,
  MAX_CAPTURED_REASON,
} from "../../interventions/capture";
import { scoreBlockedFirings } from "../telemetry/score-blocked-firings";
import { hideSecrets } from "@/lib/telemetry/hide-secrets";

const captureSchema = z
  .object({
    entryId: z.string().trim().min(1),
    outcome: z.enum(INTERVENTION_OUTCOMES),
    level: z.string().trim().min(1),
    phase: z.string().trim().min(1),
    itemId: z.string().trim().min(1).optional(),
    tool: z.string().trim().min(1).optional(),
    // Bounded here as well as by the builder. The builder is the ordinary
    // route and truncates; this bound is what stops a caller that assembled
    // its own payload writing a multi-kilobyte heredoc into a table sized
    // for recognisable fragments.
    command: z
      .string()
      .max(MAX_CAPTURED_COMMAND + 32)
      .optional(),
    message: z.string().max(MAX_CAPTURED_MESSAGE).optional(),
    overrideReason: z.string().trim().min(1).max(MAX_CAPTURED_REASON).optional(),
  })
  .strict();

const inputSchema = z
  .object({
    sessionId: z.string().trim().min(1),
    rootSessionId: z.string().trim().min(1).optional(),
    // Bounded: one decision produces at most one finding per catalogue
    // entry, so a payload far larger than the catalogue is a malformed
    // caller rather than a busy one.
    captures: z.array(captureSchema).min(1).max(50),
  })
  .strict();

export type RecordInterventionInput = z.infer<typeof inputSchema>;

export interface RecordInterventionOutput {
  /** The written rows, in the order they were supplied. */
  readonly recorded: readonly { readonly id: string; readonly entryId: string }[];
  /**
   * Ids of this session's earlier firings that were scored as a result of
   * this call — see `../telemetry/score-blocked-firings.ts`.
   *
   * Reported rather than silent, and that is the whole reason the field
   * exists: a derivation whose only effect is a row in another table is one
   * whose failure is indistinguishable from its success, and the table it
   * writes to stayed empty for its entire existence without anything
   * saying so. Empty on the overwhelming majority of calls, which have
   * nothing older to score.
   */
  readonly derivedScores: readonly string[];
}

interface InsertedRow {
  id: bigint;
  entry_id: string;
}

// Stryker disable all : module-level metadata read into the registry at
// import, before any test body runs. See
// `scripts/check-operation-metadata-mutants.mjs`.
/**
 * What one `captures` entry contains — the fact `array<object>` withholds.
 *
 * The outcome vocabulary is interpolated from `INTERVENTION_OUTCOMES`, the
 * same constant the schema enforces, so the documented set cannot drift from
 * the accepted one.
 */
const RECORD_INTERVENTION_CONTRACT = {
  rules: [
    {
      fields: ["captures", "captures.entryId", "captures.outcome"],
      rule:
        "`captures` is an array of objects, one per intervention that fired in a single " +
        "decision. Each entry REQUIRES `entryId` (the catalogue entry that fired), `outcome` " +
        `(one of ${INTERVENTION_OUTCOMES.join(", ")}), \`level\`, and \`phase\`. Each may also ` +
        "carry `itemId`, `tool`, `command`, `message` and `overrideReason`. The element is " +
        "strict: an extra or misspelled key is refused, not dropped. Example: " +
        '[{"entryId": "broad-git-add-on-shared-checkout", "outcome": "blocked", ' +
        '"level": "block-overridable", "phase": "pre", "tool": "Bash"}].',
    },
    {
      fields: ["captures", "captures.overrideReason"],
      rule:
        `Send between 1 and 50 entries — one decision produces at most one entry per catalogue ` +
        "entry, so a larger batch is a malformed caller rather than a busy one. Set " +
        "`overrideReason` only on an entry whose `outcome` is `overridden`: it is the record of " +
        "why a block was walked past, and it is the only place that reason survives.",
    },
    {
      fields: ["sessionId", "rootSessionId"],
      rule:
        "`sessionId` is whose decision this was, and sits on the envelope rather than on each " +
        "entry because one call carries one session's single decision. Pass `rootSessionId` too " +
        "when the session is part of a crew, so firings can be surveyed per crew rather than " +
        "per agent.",
    },
  ],
  example: {
    sessionId: "sess_4b19",
    captures: [
      {
        entryId: "broad-process-kill",
        outcome: INTERVENTION_OUTCOMES[2],
        level: "block-overridable",
        phase: "pre",
      },
    ],
  },
} as const;

export const recordIntervention = defineOperation({
  name: "record_intervention",
  kind: "write",
  summary: "Records intervention firings from one decision, so they can be surveyed and scored.",
  contract: RECORD_INTERVENTION_CONTRACT,
  // Stryker restore all
  input: inputSchema,
  async handler(
    ctx: ServiceContext,
    input: RecordInterventionInput,
  ): Promise<RecordInterventionOutput> {
    const recorded: { id: string; entryId: string }[] = [];

    // Sequential rather than one multi-row insert. The rows are few — one
    // per triggered entry, and more than a couple triggering on one call is
    // already unusual — and a per-row insert keeps the returned ids
    // unambiguously in the caller's order, which is what the survey
    // attributes answers by.
    for (const capture of input.captures) {
      const rows = await ctx.db.$queryRawUnsafe<InsertedRow[]>(
        `INSERT INTO "intervention_events"
           ("entry_id", "session_id", "root_session_id", "item_id",
            "outcome", "level", "phase", "tool", "command", "message", "override_reason")
         VALUES ($1, $2, $3, $4, $5::"InterventionOutcome", $6, $7, $8, $9, $10, $11)
         RETURNING "id", "entry_id"`,
        capture.entryId,
        input.sessionId,
        input.rootSessionId ?? null,
        capture.itemId ?? null,
        capture.outcome,
        capture.level,
        capture.phase,
        capture.tool ?? null,
        capture.command == null ? null : hideSecrets(capture.command),
        capture.message == null ? null : hideSecrets(capture.message),
        capture.overrideReason == null ? null : hideSecrets(capture.overrideReason),
      );
      const row = rows[0]!;
      recorded.push({ id: String(row.id), entryId: row.entry_id });
    }

    // The capture seam. Scores this session's EARLIER blocked firings —
    // never the ones just written, which nothing has happened after yet.
    // See `../telemetry/score-blocked-firings.ts` for why a later firing is
    // the trigger and what that leaves unscored.
    //
    // Runs after the inserts and cannot affect them: it swallows its own
    // failures, and its result is reported rather than acted on. A firing
    // recorded is the caller's real work; measuring an earlier firing in the
    // same session is bookkeeping, and bookkeeping must not be able to fail
    // the write that carries it.
    const derivedScores = await scoreBlockedFirings(ctx, input.sessionId);

    return { recorded, derivedScores };
  },
});

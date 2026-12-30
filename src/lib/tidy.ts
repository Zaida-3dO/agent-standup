// The board keeping itself tidy, by fixed rules. Run by the sweep.
//
// Each rule either makes a state change that the record leaves no doubt
// about, or lists a proposal for a person to judge. `tidy.mode` decides
// whether the changes are written: `report` (the default) writes nothing.
//
// The rules, for tasks and subtasks nobody holds (a live claim on an item or
// anything under it leaves it alone):
//
//   unblocked      blocked until a time that has passed, or naming one item
//                  that has since been delivered  -> on_deck
//   children_done  never worked on itself, every child closed and at least
//                  one delivered                  -> merged
//   landed         every pull request on record is merged, no commit recorded
//                  after it, no open loop         -> merged
//   abandoned      planning, executing or in review, its claim ended and
//                  nothing since                  -> on_deck
//
// `children_done`, `landed` and `abandoned` also wait for the item to have
// been quiet for `tidy.idle_after_seconds`. A project needs no rule: its
// column is derived from its children on every read.
//
// A rule moves an item once. One that is open again after that rule moved it
// was put back by somebody, so the rule only proposes it from then on.
//
// Every change is a `state_change` event by `system` whose payload carries the
// rule and an `undo`: the `transition_item` call that puts the item back.
import { appendEvent } from "./events";
import { pullRequestStatusOf } from "./pull-requests";
import type { TransactionHandle } from "./service/context";
import { ConflictError, GuardRejectedError } from "./service/errors";
import { guardRegistry, GuardRegistry } from "./service/state-machine/guard";
import { applyTransition } from "./service/state-machine/transition";
import { SUMMARY_REQUIRED_GUARD_ID } from "./service/guards/summaries";
import type { SettingsSnapshot } from "./settings";

export type TidyRule = "unblocked" | "children_done" | "landed" | "abandoned" | "stuck_project";

export interface TidyEntry {
  readonly itemId: string;
  readonly title: string;
  readonly from: string;
  /** Absent on a proposal that names no single destination. */
  readonly to?: string;
  readonly rule: TidyRule;
  readonly reason: string;
}

export interface TidyResult {
  readonly mode: "report" | "apply";
  /** Whether `changes` were written. */
  readonly applied: boolean;
  /** What the rules change (or would): no doubt on the record. */
  readonly changes: readonly TidyEntry[];
  /** What looks untidy and needs a person's decision. Never written. */
  readonly proposals: readonly TidyEntry[];
}

interface Candidate {
  id: string;
  title: string;
  state: string;
  blockedReason: string | null;
  blockedOnType: string | null;
  blockedOnPersonId: string | null;
  unblockAt: Date | null;
  pauseReason: string | null;
  resumeCondition: string | null;
  lastActivity: Date;
  claimed: boolean;
  held: boolean;
  openLoops: number;
  children: number;
  openChildren: number;
  deliveredChildren: number;
  artifacts: number;
  pullRequests: { ref: string | null; body: string | null; at: string }[] | null;
  lastCommitAt: Date | null;
}

const CLOSED = ["merged", "research_done", "wont_do", "cancelled"];
const DELIVERED = new Set(["merged", "research_done"]);
const UNDERWAY = new Set(["planning", "executing", "in_review"]);

async function readCandidates(db: TransactionHandle): Promise<Candidate[]> {
  return db.$queryRawUnsafe<Candidate[]>(
    // Who is held is worked out once, upwards from the live claims: asking it
    // per item reads the whole table again each time.
    `WITH RECURSIVE held AS (
       SELECT a."itemId" AS "id" FROM "Assignment" a WHERE a."releasedAt" IS NULL
       UNION
       SELECT c."parentId" FROM "Item" c JOIN held h ON c."id" = h."id"
        WHERE c."parentId" IS NOT NULL
     )
     SELECT i."id", i."title", i."state"::text AS "state",
            i."blockedReason", i."blockedOnType"::text AS "blockedOnType",
            i."blockedOnPersonId", i."unblockAt", i."pauseReason", i."resumeCondition",
            GREATEST(
              i."updatedAt",
              (SELECT MAX(e."ts") FROM "Event" e WHERE e."itemId" = i."id" AND e."type" <> 'nudge'),
              (SELECT MAX(a."releasedAt") FROM "Assignment" a WHERE a."itemId" = i."id")
            ) AS "lastActivity",
            EXISTS (SELECT 1 FROM "Assignment" a WHERE a."itemId" = i."id") AS "claimed",
            i."id" IN (SELECT "id" FROM held) AS "held",
            (SELECT COUNT(*)::int FROM "Event" o
              WHERE o."itemId" = i."id" AND o."type" = 'open_loop'
                AND NOT EXISTS (
                  SELECT 1 FROM "Event" c
                   WHERE c."itemId" = i."id" AND c."type" = 'open_loop_closed'
                     AND c."payload"->>'loopId' = o."payload"->>'loopId')) AS "openLoops",
            k."children", k."openChildren", k."deliveredChildren",
            (SELECT COUNT(*)::int FROM "Artifact" f WHERE f."itemId" = i."id") AS "artifacts",
            (SELECT json_agg(json_build_object('ref', f."ref", 'body', f."body", 'at', f."createdAt")
                             ORDER BY f."createdAt", f."seq")
               FROM "Artifact" f
              WHERE f."itemId" = i."id" AND f."kind" = 'pull_request') AS "pullRequests",
            (SELECT MAX(f."createdAt") FROM "Artifact" f
              WHERE f."itemId" = i."id" AND f."kind" = 'commit') AS "lastCommitAt"
       FROM "Item" i
       CROSS JOIN LATERAL (
         SELECT COUNT(*)::int AS "children",
                COUNT(*) FILTER (WHERE c."state"::text <> ALL($1::text[]))::int AS "openChildren",
                COUNT(*) FILTER (WHERE c."state"::text IN ('merged', 'research_done'))::int
                  AS "deliveredChildren"
           FROM "Item" c WHERE c."parentId" = i."id" AND c."archivedAt" IS NULL
       ) k
      WHERE i."kind" <> 'project' AND i."archivedAt" IS NULL
        AND i."state"::text <> ALL($1::text[])
      ORDER BY i."createdAt", i."id"`,
    CLOSED,
  );
}

/** What the pull request rows say: the latest row per URL is its status. */
function pullRequestsOf(item: Candidate): { merged: boolean; open: boolean; mergedAt: number } {
  const latest = new Map<string, { status: string; at: number }>();
  for (const row of item.pullRequests ?? []) {
    latest.set(row.ref ?? "", { status: pullRequestStatusOf(row.body), at: Date.parse(row.at) });
  }
  const rows = [...latest.values()];
  const merged = rows.filter((row) => row.status === "merged");
  return {
    merged: merged.length > 0,
    open: rows.some((row) => row.status === "open" || row.status === "draft"),
    mergedAt: Math.max(0, ...merged.map((row) => row.at)),
  };
}

const ITEM_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * The transition guards, less the one asking for a closing summary: nobody
 * wrote this work up, and a made-up summary would be worse than none. The
 * event says why it was closed.
 */
class TidyGuards extends GuardRegistry {
  override applicable(...move: Parameters<GuardRegistry["applicable"]>) {
    return guardRegistry.applicable(...move).filter((g) => g.id !== SUMMARY_REQUIRED_GUARD_ID);
  }
}
const tidyGuards = new TidyGuards();

type Verdict = Pick<TidyEntry, "rule" | "reason" | "to"> & { readonly change: boolean };

/** Words that only say "waiting for that item" around the item they name. */
const JOINING_WORDS = new Set(
  (
    "a after an are at be been being blocked blocker blocking by can close closed closes " +
    "complete completed completes delivered depends done finish finished finishes for has have " +
    "in is it item land landed lands merge merged merges needs of on paused project " +
    "resume ship shipped ships subtask task that the this to unblock until upon wait waiting " +
    "waits when which will"
  ).split(" "),
);

/** Whether the record asks for anything beyond the one item it names. */
function namesOnly(text: string, blocker: { title: string }): boolean {
  const rest = text
    .toLowerCase()
    .replace(ITEM_ID, " ")
    .replaceAll(blocker.title.toLowerCase(), " ");
  return (rest.match(/[\p{L}\p{N}]+/gu) ?? []).every((word) => JOINING_WORDS.has(word));
}

/** The one item a blocked or paused record names, and whether it says no more. */
async function namedBlocker(
  db: TransactionHandle,
  item: Candidate,
): Promise<{ title: string; state: string; only: boolean } | undefined> {
  const text = `${item.blockedReason ?? ""} ${item.pauseReason ?? ""} ${item.resumeCondition ?? ""}`;
  const ids = [...new Set((text.match(ITEM_ID) ?? []).map((id) => id.toLowerCase()))].filter(
    (id) => id !== item.id,
  );
  if (ids.length !== 1) return undefined;
  const rows = await db.$queryRawUnsafe<{ title: string; state: string }[]>(
    `SELECT "title", "state"::text AS "state" FROM "Item" WHERE "id" = $1`,
    ids[0],
  );
  const blocker = rows[0];
  return blocker && { ...blocker, only: namesOnly(text, blocker) };
}

async function judge(
  db: TransactionHandle,
  item: Candidate,
  idle: boolean,
  now: Date,
): Promise<Verdict | undefined> {
  if (item.held) return undefined;

  if (item.state === "blocked" || item.state === "paused") {
    if (item.unblockAt !== null) {
      // A time still to come holds it, whatever else the record names.
      if (item.unblockAt > now) return undefined;
      return {
        rule: "unblocked",
        to: "on_deck",
        change: true,
        reason: `It was blocked until ${item.unblockAt.toISOString()}, which has passed.`,
      };
    }
    const blocker = await namedBlocker(db, item);
    if (blocker === undefined || !CLOSED.includes(blocker.state)) return undefined;
    const sure = DELIVERED.has(blocker.state) && item.blockedOnType !== "person" && blocker.only;
    return {
      rule: "unblocked",
      to: "on_deck",
      change: sure,
      reason:
        `It was waiting on "${blocker.title}", which is now ${blocker.state}.` +
        (blocker.only ? "" : " Its record says more than that."),
    };
  }

  const prs = pullRequestsOf(item);

  if (item.children > 0 && item.openChildren === 0) {
    const containerOnly = !item.claimed && item.artifacts === 0 && item.openLoops === 0;
    const sure = containerOnly && item.deliveredChildren > 0;
    if (sure && !idle) return undefined;
    if (sure) {
      return {
        rule: "children_done",
        to: "merged",
        change: true,
        reason: `All ${item.children} items under it are closed and it has no work of its own.`,
      };
    }
    // Otherwise it may still have work of its own: say so, unless its pull
    // requests settle the question below.
    if (!prs.merged) {
      return idle
        ? {
            rule: "children_done",
            change: false,
            reason: `All ${item.children} items under it are closed, and it is still open.`,
          }
        : undefined;
    }
  }

  if (!idle) return undefined;

  if (prs.merged) {
    const doubts = [
      item.state === "executing" || item.state === "in_review" ? "" : `it is in ${item.state}`,
      prs.open ? "another pull request is still open" : "",
      item.openLoops > 0 ? `${item.openLoops} loop(s) are open` : "",
      item.openChildren > 0 ? `${item.openChildren} item(s) under it are open` : "",
      item.lastCommitAt !== null && item.lastCommitAt.getTime() > prs.mergedAt
        ? "a commit was recorded after the merge"
        : "",
    ].filter(Boolean);
    return {
      rule: "landed",
      to: "merged",
      change: doubts.length === 0,
      reason:
        doubts.length === 0
          ? "Its pull request is recorded as merged and nothing is open on it."
          : `A pull request is recorded as merged, but ${doubts.join(" and ")}.`,
    };
  }

  if (!UNDERWAY.has(item.state) || !item.claimed) return undefined;
  return {
    rule: "abandoned",
    to: "on_deck",
    change: !prs.open && item.openChildren === 0,
    reason:
      `Its claim ended and nothing has happened since ${item.lastActivity.toISOString()}.` +
      (prs.open ? " It has an open pull request." : "") +
      (item.openChildren > 0 ? ` ${item.openChildren} item(s) under it are open.` : ""),
  };
}

/** The `transition_item` call that puts a tidied item back. */
function undoFor(item: Candidate): Record<string, unknown> {
  const fields =
    item.state === "blocked"
      ? {
          blocked_reason: item.blockedReason,
          blocked_on_type: item.blockedOnType,
          blocked_on_person: item.blockedOnPersonId,
          unblock_at: item.unblockAt?.toISOString() ?? null,
        }
      : item.state === "paused"
        ? { pause_reason: item.pauseReason, resume_condition: item.resumeCondition }
        : {};
  const kept = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));
  return {
    id: item.id,
    to: item.state,
    ...(Object.keys(kept).length > 0 ? { fields: kept } : {}),
  };
}

/** Whether this rule has moved the item before. */
async function tidiedBefore(db: TransactionHandle, itemId: string, rule: TidyRule) {
  const rows = await db.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM "Event"
      WHERE "itemId" = $1 AND "type" = 'state_change' AND "payload"->>'tidy' = $2
      LIMIT 1`,
    itemId,
    rule,
  );
  return rows.length > 0;
}

/**
 * Locks the item and says whether it is still as judged: in the same state,
 * with nobody holding it or anything under it. The lock keeps a claim on it
 * out until the sweep commits.
 */
async function lockUnchanged(db: TransactionHandle, item: Candidate): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<{ state: string }[]>(
    `SELECT "state"::text AS "state" FROM "Item" WHERE "id" = $1 FOR UPDATE`,
    item.id,
  );
  if (rows[0]?.state !== item.state) return false;
  // A statement of its own, so it sees claims committed while the lock waited.
  const held = await db.$queryRawUnsafe<unknown[]>(
    `WITH RECURSIVE under AS (
       SELECT $1::text AS "id"
       UNION ALL
       SELECT c."id" FROM "Item" c JOIN under u ON c."parentId" = u."id"
     )
     SELECT 1 FROM "Assignment" a
      WHERE a."releasedAt" IS NULL AND a."itemId" IN (SELECT "id" FROM under)
      LIMIT 1`,
    item.id,
  );
  return held.length === 0;
}

/** Projects with work in them and no children, which nothing can move. */
async function stuckProjects(db: TransactionHandle): Promise<TidyEntry[]> {
  const rows = await db.$queryRawUnsafe<{ id: string; title: string; state: string }[]>(
    `SELECT i."id", i."title", i."state"::text AS "state" FROM "Item" i
      WHERE i."kind" = 'project' AND i."parentId" IS NULL AND i."archivedAt" IS NULL
        AND i."state"::text <> ALL($1::text[]) AND i."state" <> 'on_deck'
        AND NOT EXISTS (SELECT 1 FROM "Item" c WHERE c."parentId" = i."id")
      ORDER BY i."createdAt", i."id"`,
    CLOSED,
  );
  return rows.map((row) => ({
    itemId: row.id,
    title: row.title,
    from: row.state,
    rule: "stuck_project" as const,
    reason:
      "A project with no children cannot be moved. File it under one with " +
      "repair_stuck_projects, naming the project.",
  }));
}

export async function tidyBoard(
  db: TransactionHandle,
  settings: SettingsSnapshot,
  options: { readonly dryRun?: boolean; readonly now?: Date; readonly requestId?: string } = {},
): Promise<TidyResult> {
  const now = options.now ?? new Date();
  const mode = settings.values["tidy.mode"] as TidyResult["mode"];
  const applied = mode === "apply" && options.dryRun !== true;
  const idleMs = settings.values["tidy.idle_after_seconds"] * 1000;
  const changes: TidyEntry[] = [];
  const proposals: TidyEntry[] = [];

  // The database spends seconds compiling the whole-board read and milliseconds
  // running it, so compiling is off for this transaction.
  await db.$executeRawUnsafe("SET LOCAL jit = off");

  for (const item of await readCandidates(db)) {
    const idle = now.getTime() - item.lastActivity.getTime() >= idleMs;
    const verdict = await judge(db, item, idle, now);
    if (verdict === undefined) continue;
    const { change, ...rest } = verdict;
    const entry: TidyEntry = { itemId: item.id, title: item.title, from: item.state, ...rest };
    if (!change || entry.to === undefined) {
      proposals.push(entry);
      continue;
    }
    if (await tidiedBefore(db, item.id, entry.rule)) {
      proposals.push({
        ...entry,
        reason: `${entry.reason} This rule moved it once already and it is open again.`,
      });
      continue;
    }
    if (applied) {
      if (!(await lockUnchanged(db, item))) continue;
      try {
        await applyTransition(
          { db, settings, caller: { requestId: options.requestId }, operation: "sweep" },
          { itemId: item.id, to: entry.to, expectedFrom: item.state },
          tidyGuards,
        );
      } catch (error) {
        // It moved under the sweep: leave it for the next run.
        if (error instanceof ConflictError) continue;
        // A guard that refuses the move outright makes it a person's call.
        if (!(error instanceof GuardRejectedError)) throw error;
        proposals.push({ ...entry, reason: `${entry.reason} Not moved: ${error.message}` });
        continue;
      }
      await appendEvent(db, {
        itemId: item.id,
        actor: { actorType: "system", actorId: null, sessionId: null },
        assignmentId: null,
        type: "state_change",
        payload: { from: item.state, to: entry.to, tidy: entry.rule, undo: undoFor(item) },
        body: entry.reason,
      });
    }
    changes.push(entry);
  }

  proposals.push(...(await stuckProjects(db)));
  return { mode, applied, changes, proposals };
}

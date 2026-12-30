// The shared body behind `create_project`, `create_task` and
// `create_subtask` — SCHEMA.md §1, §1.1a (facets), §17.2 (`items.max_depth`,
// `items.default_merge_authority`, `items.inbox_project`).
//
// **Why three operations over one shared core, rather than one operation
// with a parent pointer.** `kind` is derived from depth and stored, so the
// kind an item ends up with is a *consequence* of which parent was named.
// When that is the only way to say it, a caller cannot state the thing it
// actually knows — "I want a task" — and the mismatch does not surface at
// the create at all: it surfaces several calls later, when the state machine
// refuses to transition what turned out to be a project (DECISIONS.md §13c,
// `state-machine/transition.ts`'s `ProjectHasNoStateError`). Naming the kind
// in the operation moves that refusal to the moment the choice is made, and
// costs nothing in correctness: depth is still resolved from the database
// and `kind` is still derived from it here, never trusted from the caller.
// The three operations differ only in which parent they take and what depth
// they then require; everything else — validation, area resolution, the
// insert, the event — is this module, once.
import { z } from "zod";
import { GuardRejectedError, InvalidInputError, NotFoundError } from "../errors";
import type { ServiceContext } from "../context";
import { resolveAreasRaw, setItemAreas } from "./item-areas";
import { linksInputSchema, normalizeLinks, setItemLinks } from "./item-links";
import { noSuchRepoMessage } from "./no-such-repo";
import { resolveSessionDefaults } from "./session-defaults";
import { callerEventActor } from "./event-attribution";
import { appendEvent } from "@/lib/events";
import { normalizeEmDashNoting } from "@/lib/text-normalize";
import { titleAdviceFor, TITLE_CONVENTION_RULE } from "@/lib/item-title";
import { fieldAdviceFor, FIELD_CONVENTION_RULE } from "@/lib/item-field-advice";
import {
  HEADLINE_MAX_CHARS,
  ITEM_COLUMNS,
  toItemRecord,
  toItemWriteRecord,
  type ItemLinkRecord,
  type ItemRecord,
  type ItemWriteRecord,
  type RawItemRow,
} from "./row";

/**
 * Every field a create takes that is not the parent.
 *
 * Written as a bare shape rather than a `z.object` so each operation can
 * extend it with its own parent field and apply `.strict()` itself —
 * `.strict()` on an already-built object is not inherited by an `.extend()`
 * of it in a way that keeps the refusal message stable, and the parent field
 * differs per operation by name, requiredness and meaning.
 */
export const commonCreateShape = {
  // Trimmed here, but deliberately NOT em-dash-normalised by this schema's
  // own `.transform()` — unlike every other input rule in this file. The
  // normalisation still happens, unconditionally and on the same string
  // (`insertItem` below calls `normalizeEmDashNoting` on this exact value
  // before it is ever used), but it is called from the one funnel every
  // creation path already passes through, rather than from the parse. The
  // schema alone cannot tell a caller whether the rewrite happened — a Zod
  // `.transform()` discards the input string once it returns the output —
  // and `insertItem` is where `titleAdvice` (MILESTONES.md #131) is already
  // attached to the response, so it is also where the comparison the advice
  // needs is not yet lost. `.trim()` still runs first, in the schema, for
  // the reason it always did: an em dash at the very edge of the raw string
  // ("— fix the bug") is a title-authoring choice, not whitespace, and must
  // survive trimming to be normalised at all.
  title: z.string().trim().min(1, "title is required"),
  /**
   * The one-line BLUF — what this work *is* (MILESTONES.md #107).
   * Optional, because an item minted by an importer or a source sweep has
   * nobody to write one, and refusing those mints to enforce a field the
   * caller cannot supply would be worse than the field being absent.
   * Trimmed and capped, so the slim read's whole value proposition — that
   * it is small — cannot be undone by writing a brief into it.
   */
  headline: z.string().trim().min(1).max(HEADLINE_MAX_CHARS).optional(),
  body: z.string(),
  /**
   * The area this item belongs to — a raw label, resolved through
   * `ensureAreaRaw` (auto-create, normalised; SCHEMA.md §23.1).
   *
   * `area` and `areas` are the same field in two spellings. One area is the
   * overwhelmingly common case, so making every caller wrap a single label
   * in a list would be friction with no benefit; an item that genuinely
   * spans several says so with `areas`. A task or subtask that names
   * neither inherits its parent's. Two that disagree are refused rather
   * than resolved by precedence.
   */
  area: z.string().trim().min(1).optional(),
  /** Every area this item belongs to, **primary first** — see `area`. */
  areas: z.array(z.string().trim().min(1)).min(1).optional(),
  /** An existing `repos.id`. Repos are deliberate-create only (SCHEMA.md §23.1) — never auto-created here. */
  repo: z.string().min(1).optional(),
  priority: z.enum(["P0", "P1", "P2", "P3"]).default("P2"),
  /**
   * Where this item came from. Omitted, it is taken from the calling
   * session's declaration, then the parent item, then `auto` — see
   * `resolveOrigin`.
   */
  originType: z.enum(["person", "source", "auto"]).optional(),
  originPersonId: z.string().min(1).optional(),
  /**
   * How much the system may act on this item (SCHEMA.md §1.2).
   *
   * `.optional()` rather than `.default("autonomous")`, for the reason
   * `needsVisualReview` above is: a `.default()` resolves before the handler
   * runs, so an omitted field and an explicitly-autonomous one would arrive
   * indistinguishable — and a session that declared `supervised` would find
   * its declaration silently outranked by a default nobody chose. The
   * fallback to `autonomous` still happens, in `insertItem`, after the
   * session's declaration has had its chance.
   */
  driveMode: z.enum(["autonomous", "supervised", "manual"]).optional(),
  /** Omitted = `items.default_merge_authority` (SCHEMA.md §17.2). */
  mergeAuthority: z.enum(["pre-approved", "needs-approval", "agent-judgement", "pr"]).optional(),
  /**
   * Omitted = inherited from `repo.needsVisualReview` (MILESTONES.md #126),
   * or `false` when there is no `repo`. Left `optional()` rather than
   * `.default(false)` deliberately: a `.default()` resolves before the
   * handler ever runs, so by the time the handler could check "did the
   * caller actually say something" the answer would already be lost — the
   * exact silent-default shape #126 was filed against. An explicit
   * `false` on a `true`-repo is a real override (back-end-only work in a
   * repo that generally needs visual review), not a no-op, so the
   * resolution has to happen after this schema, not inside it — see
   * `insertItem` below, which is where every creation path resolves it.
   */
  needsVisualReview: z.boolean().optional(),
  difficulty: z.record(z.string(), z.number().int().min(1).max(5)).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  /**
   * The item's external pointers — `[{key: "slack", url: "..."}]`.
   *
   * Accepted at creation rather than only through a later edit because the
   * pointers are usually the reason the item is being minted at all: a
   * ticket or a chat thread is what prompted the work, and a caller that
   * has to mint first and then patch can leave the item briefly unfindable
   * by the very reference it exists for.
   *
   * Omitted means no links, which is distinct from `[]` only in intent —
   * both store nothing. Unlike `area`, nothing is inherited and nothing is
   * required: most items carry none.
   */
  links: linksInputSchema.optional(),
  /**
   * Return the whole `items` row rather than the slim default — the same
   * flag the reads and the other writes take (MILESTONES.md #107). Off by
   * default.
   *
   * Declared once here rather than four times, because all four creates
   * spread this shape and a flag that only three of them carried would be
   * the inconsistency this convention exists to remove.
   *
   * **Why a create is slimmed at all, when #231 waived the family.** That
   * waiver reasoned that a create is the only way a caller learns the
   * generated `id` and the server-derived fields, which is true and is why
   * the slim shape here is not the bare five: `toCreatedWriteRecord` keeps
   * the server-decided `kind`, `parentId`, `depth` and `priority` beside
   * them. What it does not justify is echoing `body` and `customFields` —
   * the caller sent those in the very same call, so they are the one part
   * of the response it provably already holds. A create carrying a
   * 20,000-character brief paid ~20,000 characters to be told its own
   * brief back.
   */
  full: z.boolean().default(false),
} as const;

/**
 * The conditional requirements, for `describe_tool`: the fields the schema
 * calls optional that some calls cannot do without.
 */
export const COMMON_CREATE_CONDITIONALLY_REQUIRED: Readonly<Record<string, string>> = Object.freeze(
  {
    area: "required (or areas) on a project; a task or subtask inherits its parent's",
    originPersonId:
      "required when originType is person and neither the session nor a parent names one",
  },
);

/**
 * The rules every create enforces that its schema cannot state — what
 * `describe_tool` hands a caller (MILESTONES.md #111).
 *
 * Shared by `create_project`, `create_task` and `create_subtask` because the
 * rules are genuinely the same rules: all three resolve the session's
 * declaration through this module's `insertItem`, so three copies would be
 * three chances for one to drift from the behaviour all three share. Each
 * operation adds the rule about its own parent field on top, because that is
 * the part that really does differ per operation.
 *
 * Declared beside the checks it describes rather than in a catalogue of
 * every operation's rules: a rule and its enforcement changing together is
 * the only arrangement in which they cannot disagree. The `fields` on each
 * entry are the paths the corresponding refusal carries, so a caller that
 * has been refused can match the rule to the rejection without reading prose.
 */
export const COMMON_CREATE_RULES = [
  {
    fields: ["originType", "originPersonId", "driveMode"],
    rule:
      "Omit the origin unless it differs: it comes from the calling session's declared " +
      "`personId`, else from the parent item, else it is `auto`. An explicit value always wins. " +
      "`originPersonId` must name an existing person (an id or an exact display name), and is " +
      "needed when `originType` is `person` and neither the session nor a parent names one.",
  },
  {
    fields: ["area", "areas"],
    rule:
      "A task or subtask with neither inherits its parent's areas; a project must name one. " +
      "Both may be sent when `areas` includes `area`, which is then the primary.",
  },
  {
    fields: ["repo"],
    rule:
      "A task or subtask with no `repo` inherits its parent's. `repo` must name an existing, " +
      "non-archived row in the Repo table (its id, or an exact display name) — repos are " +
      "deliberate-create only and are never auto-created from this field. An archived repo is " +
      "refused the same as one that never existed, and the refusal itself lists the valid ids " +
      "(closest matches first). From MCP: `get_board` shows `repo` by default, and `list_items` " +
      "shows it with `full: true`; there is no operation that enumerates the Repo table from MCP. " +
      "The direct enumeration is `list_repos` [http/cli], for HTTP/CLI callers only.",
  },
  {
    fields: ["headline"],
    rule:
      `\`headline\` is capped at ${HEADLINE_MAX_CHARS} characters and is optional — omit it rather ` +
      "than trim to fit. The cap is enforced but not visible in the schema (a bare capped string), " +
      "so this is the only place it is stated before you are refused for it.",
  },
  {
    fields: ["headline", "body"],
    rule: FIELD_CONVENTION_RULE,
  },
] as const;

/** The parsed common fields, as every create operation's handler receives them. */
export type CommonCreateInput = z.infer<z.ZodObject<typeof commonCreateShape>>;

const MERGE_AUTHORITY_TO_DB: Record<
  string,
  "pre_approved" | "needs_approval" | "agent_judgement" | "pr"
> = {
  "pre-approved": "pre_approved",
  "needs-approval": "needs_approval",
  "agent-judgement": "agent_judgement",
  // The one value whose API and DB spellings coincide: `pr` is a single
  // word, so there is no hyphen to convert. Listed explicitly rather than
  // left to a fallback, because this map is also what decides which values
  // the operation ACCEPTS -- an unmapped value is refused.
  pr: "pr",
};

/**
 * The parent's depth, as the number of ancestor hops to a root.
 *
 * One query answers both "does the parent exist" (an empty result set) and
 * "how deep is it" (the row count), so the depth guard below is checked
 * against a resolved depth rather than a caller-supplied one — trusting a
 * caller's depth would make the guard decorative.
 *
 * Returns `undefined` when no row with that id exists, which every caller
 * turns into its own `not_found` naming its own field: `create_task` blames
 * `projectId`, `create_subtask` blames `taskId`. A shared throw here would
 * name a field the caller never sent.
 */
export async function ancestorDepthOf(
  ctx: ServiceContext,
  parentId: string,
): Promise<number | undefined> {
  const ancestorRows = await ctx.db.$queryRawUnsafe<{ id: string }[]>(
    `WITH RECURSIVE ancestors AS (
       SELECT "id", "parentId" FROM "Item" WHERE "id" = $1
       UNION ALL
       SELECT i."id", i."parentId"
       FROM "Item" i JOIN ancestors a ON i."id" = a."parentId"
     )
     SELECT "id" FROM ancestors`,
    parentId,
  );
  return ancestorRows.length === 0 ? undefined : ancestorRows.length;
}

/** The kind stored for an item at `depth` — SCHEMA.md §1's "derived from depth". */
export function kindForDepth(depth: number): "project" | "task" | "subtask" {
  return depth === 0 ? "project" : depth === 1 ? "task" : "subtask";
}

/**
 * The title convention as a contract rule, shared by every create (#131).
 *
 * One constant rather than the same sentence written into four operations,
 * for the reason `complete_item`'s contract interpolates its caps instead of
 * retyping them: a rule that exists in four places is a rule three of them
 * will eventually disagree about, and the disagreement is silent because
 * nothing fails when documentation is wrong.
 *
 * The prose itself comes from `item-title.ts`, beside the check that applies
 * it — so the convention a caller reads and the convention the server acts on
 * are the same string.
 */
export const TITLE_CONVENTION_CONTRACT_RULE = {
  fields: ["title"],
  rule: TITLE_CONVENTION_RULE,
} as const;

/**
 * A created item, plus anything the create resolved that the caller did not
 * state (MILESTONES.md #126's third part, generalised).
 *
 * A distinct type from `ItemRecord` rather than a widening of it, because
 * the extra field is true of *this call* and not of the row: re-read the item
 * tomorrow and there is no advice, because nothing was authored. Putting it
 * on `ItemRecord` would oblige every read on every surface to carry a key
 * that is always absent, and would invite a reader to treat it as stored
 * state.
 */
export interface CreatedItem extends ItemRecord {
  /**
   * A note on the title, when it departs from the convention (#131).
   *
   * Absent when there is nothing to say. Advisory in full: the item is
   * created either way, and nothing downstream reads this.
   */
  readonly titleAdvice?: string;
  /**
   * A note on the other fields a person reads — the headline, the body, and a
   * subtask whose title reads like an implementation step.
   *
   * Same posture as `titleAdvice`: advice about THIS call, absent when there
   * is nothing to say, never stored on the row, and the create succeeds
   * either way.
   */
  readonly fieldAdvice?: string;
}

/**
 * What a create returns by default — the write receipt, plus the fields the
 * server decided rather than the caller.
 *
 * **Wider than `ItemWriteRecord`, and deliberately so.** #231 waived the
 * create family from slimming on the grounds that a create is the only way
 * a caller learns what the server derived, and that argument is correct as
 * far as it goes. The dividing line this shape draws is therefore **not**
 * "the five cheapest fields" but *who decided the value*: everything the
 * SERVER resolves stays, because a caller cannot predict it and would have
 * to re-read the row to learn it — which trades one round trip for another
 * and makes the flag pointless.
 *
 * What the server resolves, and none of it is guessable from the call:
 * `kind` and `depth` are computed from the resolved parent; `parentId` may
 * have come from the `"inbox"` sentinel; `priority` is defaulted; `area`
 * and `areas` are normalised and de-duplicated, and an unseen area is
 * created on the way through; `needsVisualReview` is inherited from the
 * `repo` row (#126); and `originType`, `originPersonId`, `driveMode` and
 * `mergeAuthority` are inherited from the session's declaration (#111), so
 * a declared session creates without restating any of them.
 *
 * **What the waiver does not cover is `body` and `customFields`**, which
 * are the two unbounded columns and the entire measured cost. Unlike every
 * other field here, the caller supplied them in the same call — echoing
 * them back is the one part of the response that can be guaranteed to tell
 * a caller something it already knows.
 *
 * `titleAdvice` rides along under the same rule it already follows: present
 * only when there is something to say, because it is advice about *this
 * call* rather than state on the row.
 */
export interface CreatedWriteRecord extends ItemWriteRecord {
  readonly kind: ItemRecord["kind"];
  readonly parentId: ItemRecord["parentId"];
  readonly depth: number;
  readonly priority: ItemRecord["priority"];
  /**
   * The resolved area set, and its primary.
   *
   * Server-resolved in a way the caller cannot predict: the labels are
   * normalised and de-duplicated, so `["Web Platform", "web-platform",
   * "infra"]` comes back as `["web-platform", "infra"]`, and an area named
   * for the first time is created on the way through. A caller that echoed
   * back what it sent would have the wrong set.
   */
  readonly area: string;
  readonly areas: readonly string[];
  /**
   * The resolved link set — present for exactly the reason `areas` is, and
   * failing the same test if it were left out.
   *
   * A caller cannot echo back what it sent and be right: keys are
   * lowercased and whitespace-collapsed, the pair `(key, url)` is
   * de-duplicated, and the set comes back ordered by key then url rather
   * than in the order it was given — so an item created with
   * `[{key: "Slack", …}, {key: "slack", …}]` carries one link, spelled
   * differently from either.
   *
   * Empty on an item created without any, never absent, so a caller need
   * not branch on whether the field is there.
   */
  readonly links: readonly ItemLinkRecord[];
  /**
   * Inherited from the `repo` row when the caller did not state it
   * (MILESTONES.md #126), so it is frequently a value the call never
   * contained.
   */
  readonly needsVisualReview: boolean;
  /**
   * Resolved from the session's declaration when the call omitted them
   * (MILESTONES.md #111, `session-defaults.ts`). A session that declared a
   * person and a drive mode creates without restating either, and these are
   * the only place the resolution is visible.
   */
  readonly originType: ItemRecord["originType"];
  readonly originPersonId: ItemRecord["originPersonId"];
  readonly driveMode: ItemRecord["driveMode"];
  readonly mergeAuthority: ItemRecord["mergeAuthority"];
  /** See `CreatedItem.titleAdvice` — carried through, since it is about this call. */
  readonly titleAdvice?: string;
  /** See `CreatedItem.fieldAdvice` — carried through, since it is about this call. */
  readonly fieldAdvice?: string;
}

/**
 * Narrows a created item to what a create returns by default.
 *
 * Applied at the four operation handlers rather than inside `insertItem`,
 * mirroring where #234 put the same decision for `reparent_item`: the core
 * insert keeps returning the whole record, and each operation decides what
 * its own contract hands back. That keeps one shape in the plumbing and the
 * contract choice visible at the boundary a caller actually reaches.
 */
export function toCreatedWriteRecord(record: CreatedItem): CreatedWriteRecord {
  return {
    ...toItemWriteRecord(record),
    kind: record.kind,
    parentId: record.parentId,
    depth: record.depth,
    priority: record.priority,
    area: record.area,
    areas: record.areas,
    links: record.links,
    needsVisualReview: record.needsVisualReview,
    originType: record.originType,
    originPersonId: record.originPersonId,
    driveMode: record.driveMode,
    mergeAuthority: record.mergeAuthority,
    // Spread conditionally, so an item whose title is fine carries no key —
    // the same posture `insertItem` uses when it attaches the advice.
    ...(record.titleAdvice === undefined ? {} : { titleAdvice: record.titleAdvice }),
    ...(record.fieldAdvice === undefined ? {} : { fieldAdvice: record.fieldAdvice }),
  };
}

/** What a child takes from its parent when the call does not say. */
interface ParentDefaults {
  readonly originType: "person" | "source" | "auto";
  readonly repo: string | null;
  readonly areas: readonly string[];
  /** The person named on the parent, or on its nearest ancestor that names one. */
  readonly person: string | undefined;
}

async function readParentDefaults(
  ctx: ServiceContext,
  parentId: string,
): Promise<ParentDefaults | undefined> {
  const rows = await ctx.db.$queryRawUnsafe<
    {
      id: string;
      originType: ParentDefaults["originType"];
      originPersonId: string | null;
      repo: string | null;
      area: string;
    }[]
  >(
    `WITH RECURSIVE chain AS (
       SELECT i.*, 0 AS "up" FROM "Item" i WHERE i."id" = $1
       UNION ALL
       SELECT p.*, c."up" + 1 FROM "Item" p JOIN chain c ON p."id" = c."parentId"
     )
     SELECT "id", "originType"::text AS "originType", "originPersonId", "repo", "area"
       FROM chain ORDER BY "up"`,
    parentId,
  );
  const parent = rows[0];
  if (!parent) return undefined;
  const extra = await ctx.db.$queryRawUnsafe<{ areaId: string }[]>(
    `SELECT "areaId" FROM "ItemArea" WHERE "itemId" = $1 AND "areaId" <> $2 ORDER BY "areaId"`,
    parent.id,
    parent.area,
  );
  return {
    originType: parent.originType,
    repo: parent.repo,
    areas: [parent.area, ...extra.map((row) => row.areaId)],
    person: rows.find((row) => row.originPersonId !== null)?.originPersonId ?? undefined,
  };
}

/**
 * The repo row a create names, by id or by an exact display name, or the
 * parent's when it names none.
 */
async function resolveRepo(
  ctx: ServiceContext,
  named: string | undefined,
  inherited: string | null,
): Promise<{ id: string; needsVisualReview: boolean } | null> {
  const wanted = named ?? inherited;
  if (wanted === null) return null;
  const rows = await ctx.db.$queryRawUnsafe<{ id: string; needsVisualReview: boolean }[]>(
    `SELECT "id", "needsVisualReview" FROM "Repo"
      WHERE "archivedAt" IS NULL AND (lower("id") = lower($1) OR lower("displayName") = lower($1))
      ORDER BY ("id" = $1) DESC`,
    wanted,
  );
  const row = rows[0];
  // An exact id wins; otherwise the name has to identify one repo.
  if (row && (row.id === wanted || rows.length === 1)) {
    if (named === undefined) ctx.filled?.push(`repo: filled "${row.id}" from the parent`);
    else if (row.id !== named) ctx.filled?.push(`repo: read "${named}" as "${row.id}"`);
    return row;
  }
  // A parent on an archived repo passes nothing down.
  if (named === undefined) return null;
  throw new NotFoundError(await noSuchRepoMessage(ctx.db, named), { fields: ["repo"] });
}

/** An existing person's id, given their id or exact display name. */
async function resolvePerson(ctx: ServiceContext, named: string): Promise<string> {
  const rows = await ctx.db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT "id" FROM "Person"
      WHERE "id" = $1 OR ("archivedAt" IS NULL AND lower("displayName") = lower($1))
      ORDER BY ("id" = $1) DESC`,
    named,
  );
  const row = rows[0];
  if (!row || (row.id !== named && rows.length > 1)) {
    throw new NotFoundError(`No such person: ${named}.`, { fields: ["originPersonId"] });
  }
  if (row.id !== named) ctx.filled?.push(`originPersonId: read "${named}" as "${row.id}"`);
  return row.id;
}

/**
 * The origin a create records: what the call says, then the session's
 * declaration, then the parent's, then `auto`. A person origin takes the
 * session's person, else the nearest one up the parent chain, and is refused
 * when neither names one.
 */
async function resolveOrigin(
  ctx: ServiceContext,
  input: CommonCreateInput,
  parent: ParentDefaults | undefined,
) {
  const declared = await resolveSessionDefaults(ctx, input);
  if (input.originType === undefined && declared.originType !== undefined) {
    ctx.filled?.push("originType: filled from the session's declared person");
  }
  const originType = declared.originType ?? parent?.originType ?? "auto";
  if (declared.originType === undefined) {
    ctx.filled?.push(`originType: filled "${originType}"${parent ? " from the parent" : ""}`);
  }
  if (originType !== "person") return { ...declared, originType };

  let person = declared.originPersonId;
  if (person === undefined && parent?.person !== undefined) {
    person = parent.person;
    ctx.filled?.push("originPersonId: filled from the parent");
  }
  if (person === undefined) {
    throw new InvalidInputError(
      "originPersonId is required when originType is person — neither this session's " +
        "registration nor a parent item names one.",
      { fields: ["originPersonId"] },
    );
  }
  return { ...declared, originType, originPersonId: await resolvePerson(ctx, person) };
}

/**
 * Inserts the item and appends its create event.
 *
 * `parentId` and the depth it resolved to arrive already validated by the
 * operation that called this — each of the three has a different thing to
 * say about a parent that is missing or at the wrong depth, and saying it in
 * the caller is what lets the message name the field the caller actually
 * sent.
 */
export async function insertItem(
  ctx: ServiceContext,
  input: CommonCreateInput,
  parent: { id: string | null; depth: number },
): Promise<CreatedItem> {
  // The em-dash rewrite (text-normalize.ts), applied here rather than in the
  // schema's own `.transform()` — see `commonCreateShape.title`'s comment
  // for why. `titleWasRewritten` is what lets the advice below say so; every
  // write below this line uses `title` (the normalised value), never
  // `input.title` (the raw one), so the stored row is unaffected by where
  // the call happens to live.
  const { value: title, rewritten: titleWasRewritten } = normalizeEmDashNoting(input.title);

  // items.max_depth (SCHEMA.md §17.2): "A runaway guard on the item tree:
  // a create that would exceed this depth is refused rather than allowed
  // to grow without bound."
  if (parent.depth > ctx.settings.values["items.max_depth"]) {
    throw new GuardRejectedError(
      "items.max_depth",
      `Creating this item would put it at depth ${parent.depth}, past the configured maximum of ${ctx.settings.values["items.max_depth"]}.`,
      { fields: ["parentId"] },
    );
  }

  // Everything the call left out is resolved here, the one funnel every
  // creation path passes through, so all of them fill alike.
  const from = parent.id === null ? undefined : await readParentDefaults(ctx, parent.id);
  const resolved = await resolveOrigin(ctx, input, from);
  const driveMode = resolved.driveMode ?? "autonomous";

  // `parent.depth` is `ancestorDepthOf`'s ancestor ROW COUNT, which is
  // exactly the absolute depth the NEW item lands at — 0 when there is no
  // parent, 1 under a root, and so on. That is the same number `kindForDepth`
  // has always consumed, so `kind` and `depth` are two readings of one value
  // and are written from it together rather than computed twice.
  //
  // Stated here because the two depth helpers in this codebase deliberately
  // differ by one — `ancestorDepthOf` (a row count) and `depthOf` (absolute)
  // — and taking the wrong one would type every created item one level too
  // shallow while `kind` stayed right, which no test of `kind` would catch.
  const depth = parent.depth;
  const kind = kindForDepth(depth);

  // `ensureArea` (areas.ts) takes a Prisma client's `.area` delegate,
  // which `TransactionHandle` deliberately does not expose (context.ts —
  // an operation cannot open a second transaction through it). Resolve
  // the areas with the same normalise-and-upsert semantics against this
  // transaction's own raw handle instead, so an area minted here and the
  // item that names it commit or roll back together.
  //
  // Resolved before the insert so the whole call fails without writing an
  // item when an area is unusable (a label that normalises to empty).
  if (input.area !== undefined && input.areas !== undefined) {
    throw new InvalidInputError(
      "Send area or areas, not both: they name different areas and neither is preferred.",
      { fields: ["areas"] },
    );
  }
  let areaNames = input.areas ?? (input.area === undefined ? undefined : [input.area]);
  if (areaNames === undefined && from !== undefined) {
    areaNames = [...from.areas];
    ctx.filled?.push(`areas: filled ${areaNames.join(", ")} from the parent`);
  }
  if (areaNames === undefined) {
    throw new InvalidInputError(
      "A project has nothing to inherit from, so send area (or areas) naming where it belongs.",
      { fields: ["areas"] },
    );
  }
  const resolvedAreas = await resolveAreasRaw(ctx, areaNames);
  const resolvedArea = resolvedAreas[0]!;

  // Inheritance is a default, never a lock (MILESTONES.md #126): an
  // explicit `true` or `false` from the caller wins over what the repo says.
  const repo = await resolveRepo(ctx, input.repo, from?.repo ?? null);
  const needsVisualReview = input.needsVisualReview ?? repo?.needsVisualReview ?? false;

  const mergeAuthority =
    MERGE_AUTHORITY_TO_DB[
      resolved.mergeAuthority ?? ctx.settings.values["items.default_merge_authority"]
    ];

  const id = crypto.randomUUID();
  const rows = await ctx.db.$queryRawUnsafe<RawItemRow[]>(
    `INSERT INTO "Item" (
       "id", "parentId", "kind", "depth", "title", "headline", "body", "state", "priority",
       "originType", "originPersonId", "area", "repo", "needsVisualReview",
       "driveMode", "mergeAuthority", "difficulty", "customFields",
       "updatedAt"
     ) VALUES (
       $1, $2, $3::"ItemKind", $4, $5, $6, $7, 'on_deck'::"ItemState", $8::"Priority",
       $9::"OriginType", $10, $11, $12, $13,
       $14::"DriveMode", $15::"MergeAuthority", $16::jsonb, $17::jsonb,
       CURRENT_TIMESTAMP
     )
     RETURNING ${ITEM_COLUMNS}`,
    id,
    parent.id,
    kind,
    depth,
    title,
    input.headline ?? null,
    input.body,
    input.priority,
    resolved.originType,
    resolved.originPersonId ?? null,
    resolvedArea,
    repo?.id ?? null,
    needsVisualReview,
    driveMode,
    mergeAuthority,
    input.difficulty ? JSON.stringify(input.difficulty) : null,
    input.customFields ? JSON.stringify(input.customFields) : null,
  );
  const row = rows[0];
  if (!row) {
    throw new NotFoundError("Item insert returned no row.", { fields: [] });
  }

  // The full area set, written by the one function that owns both
  // representations. `Item.area` above already holds the primary; this
  // records every area including that one, so the join table is the
  // complete set rather than "the extras" — a reader never has to union
  // the two to get the answer.
  //
  // `row.areas` is patched rather than re-selected: the `ITEM_COLUMNS`
  // subquery ran as part of the INSERT ... RETURNING above, before these
  // rows existed, so the value it returned is the pre-write fallback. The
  // set just written is what this call created, by definition.
  await setItemAreas(ctx, row.id, resolvedAreas);
  row.areas = resolvedAreas;

  // The links, written and patched onto the row for exactly the reasons the
  // areas above are: the `ITEM_COLUMNS` subquery ran as part of the
  // `INSERT ... RETURNING`, before these rows existed, so the value it
  // returned is the empty pre-write fallback rather than what this call
  // created.
  //
  // Normalised here rather than in the schema so the scheme refusal is the
  // one sentence every write path produces — see `linksInputSchema`. That
  // means an unusable URL fails the call after the item row is inserted, and
  // that is correct rather than merely tolerable: every creation path runs
  // inside one transaction, so the refusal rolls the insert back and no item
  // exists carrying a link the caller was told was rejected.
  //
  // Sorted to match what a subsequent read returns. `normalizeLinks`
  // preserves the caller's order, but `ITEM_LINKS_COLUMN` orders by key then
  // url — so echoing the input order here would make the create response and
  // the very next `get_item` disagree about an item nothing had touched.
  if (input.links !== undefined) {
    const links = normalizeLinks(input.links);
    await setItemLinks(ctx, row.id, links);
    row.links = [...links].sort((a, b) => a.key.localeCompare(b.key) || a.url.localeCompare(b.url));
  }

  // "Every mutating call appends a row" (SCHEMA.md §3). A create has no
  // prior value to diff, so it is recorded as a field-change from null —
  // the same event type an ordinary edit uses, which is what keeps
  // "when did this item come to exist" answerable from the one ledger
  // rather than a special case only creates get.
  //
  // Through `appendEvent` rather than an inline INSERT (#102): that is the
  // module's stated invariant, and it is what gets `sessionId` onto the
  // row. A five-column insert had nowhere to put it.
  //
  // No assignment lookup here, unlike the other three: the item is being
  // created by this very call, so nobody can be holding a claim on it yet.
  // Querying for one would be asking a question whose answer is known.
  await appendEvent(ctx.db, {
    itemId: row.id,
    actor: callerEventActor(ctx.caller),
    type: "field_change",
    payload: { field: "state", from: null, to: "on_deck" },
  });

  // The title convention (MILESTONES.md #131), answered on the way out.
  //
  // Attached to a create that **succeeded** rather than refusing one: the
  // convention is a matter of authorship, and `item-title.ts` carries the
  // full argument for why no predicate can decide it for every string. The
  // note reaches the one caller positioned to act on it, at the one moment
  // the title is cheap to change — a create's response, before anything
  // links to the item.
  //
  // Spread conditionally so an item whose title is already fine carries no
  // key at all, rather than a `null` every read of every create has to
  // explain. Same posture as `example` on a tool contract: absent is a
  // cleaner "nothing to say" than a present empty value.
  const record = toItemRecord(row);
  const advice = titleAdviceFor(record.title, "title", titleWasRewritten);
  // The other fields a person reads, answered the same way and for the same
  // reason (people-first board). A subtask's title is also read for the
  // shape of an implementation step: the board shows results, and steps are
  // loops on the task.
  const fieldAdvice = fieldAdviceFor({
    headline: record.headline,
    body: record.body,
    repeatCheck: { title: record.title, headline: record.headline },
    ...(record.kind === "subtask" ? { subtaskTitle: record.title } : {}),
  });
  if (advice === null && fieldAdvice === null) return record;
  return {
    ...record,
    ...(advice === null ? {} : { titleAdvice: advice }),
    ...(fieldAdvice === null ? {} : { fieldAdvice }),
  };
}

// The one normalising step in front of every operation's schema.
//
// A call that says something clearly, in the wrong spelling or the wrong
// slot, is put right here instead of being refused. Run by the runtime
// before the schema parse, so every adapter and every fold gets the same
// answer.
//
// Three rules hold for everything below:
//
//   - Only rewrite what has one sensible reading. Anything ambiguous is left
//     alone, and the schema refuses it as it always would.
//   - Say what was done. Each change adds a line to `filled`, which rides
//     back on the response.
//   - No database. A value that needs a row to derive it (an area inherited
//     from a parent, say) is filled by the operation that reads the row, into
//     the same list.
import type { Caller } from "./context";
import { decodeLeaseKey } from "@/lib/lease-key";

export interface Normalised {
  readonly input: unknown;
  readonly filled: string[];
}

type Fields = Record<string, unknown>;
type Note = (line: string) => void;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const present = (value: unknown): boolean => value !== undefined && value !== null && value !== "";

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

const bare = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/** A table's own entry: `constructor` and the like name nothing. */
const entry = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

/**
 * Rewrites `fields[key]` to the allowed value it unambiguously names: any
 * case, hyphen, underscore or space spelling of one, or a listed synonym.
 */
function spell(
  fields: Fields,
  key: string,
  allowed: readonly string[],
  note: Note,
  synonyms: Readonly<Record<string, string>> = {},
): void {
  const value = fields[key];
  if (typeof value !== "string" || allowed.includes(value)) return;
  const wanted = bare(value);
  const match = allowed.find((candidate) => bare(candidate) === wanted) ?? entry(synonyms, wanted);
  if (match === undefined) return;
  fields[key] = match;
  note(`${key}: read "${value}" as "${match}"`);
}

/** Moves `from` to `to` when `to` is not already there. */
function rename(fields: Fields, from: string, to: string, note: Note): void {
  if (fields[from] === undefined || fields[to] !== undefined) return;
  fields[to] = fields[from];
  delete fields[from];
  note(`${from}: read as ${to}`);
}

/** Drops facts the call does not need, naming them. */
function drop(fields: Fields, keys: readonly string[], note: Note, why = "not used"): void {
  for (const key of keys) {
    if (fields[key] === undefined) continue;
    delete fields[key];
    note(`${key}: ${why}`);
  }
}

const WHO: Readonly<Record<string, string>> = {
  session: "agent",
  chat: "agent",
  crew: "agent",
  ai: "agent",
  human: "person",
  user: "person",
};

const STATES = [
  "on_deck",
  "planning",
  "plan_review",
  "executing",
  "in_review",
  "blocked",
  "paused",
  "merged",
  "research_done",
  "wont_do",
  "cancelled",
] as const;

// ── Creating ─────────────────────────────────────────────────────────────

function create(fields: Fields, note: Note): void {
  spell(fields, "type", ["project", "task", "subtask"], note);
  spell(fields, "originType", ["person", "source", "auto"], note);
  spell(fields, "driveMode", ["autonomous", "supervised", "manual"], note);
  spell(
    fields,
    "mergeAuthority",
    ["pre-approved", "needs-approval", "agent-judgement", "pr"],
    note,
  );
  spell(fields, "priority", ["P0", "P1", "P2", "P3"], note);

  if (typeof fields.areas === "string") {
    fields.areas = [fields.areas];
    note("areas: read as a list");
  }
  // Both spellings of the area are fine when they agree: `area` is the primary.
  const { area, areas } = fields;
  if (typeof area === "string" && Array.isArray(areas) && areas.includes(area)) {
    fields.areas = [area, ...areas.filter((other) => other !== area)];
    delete fields.area;
    note("area: merged into areas as the primary");
  }

  if (present(fields.originPersonId) && fields.originType === undefined) {
    fields.originType = "person";
    note('originType: filled "person" because originPersonId was given');
  }
}

function createWork(fields: Fields, note: Note): void {
  if (fields.type !== undefined) return;
  const project = present(fields.projectId);
  const task = present(fields.taskId);
  if (project === task) return;
  fields.type = project ? "task" : "subtask";
  note(`type: filled "${String(fields.type)}" from ${project ? "projectId" : "taskId"}`);
}

// ── Recording ────────────────────────────────────────────────────────────

/** Artifact kinds whose body is a status word rather than prose. */
const STATUS_KINDS: Readonly<Record<string, readonly [readonly string[], Record<string, string>]>> =
  {
    pull_request: [["open", "closed", "merged", "draft"], {}],
    check_run: [
      ["passing", "failing", "pending", "error"],
      { passed: "passing", success: "passing", failed: "failing", failure: "failing" },
    ],
  };

/** A headline sent where there is no headline field becomes the body's first line. */
function headlineIntoBody(fields: Fields, note: Note): void {
  const headline = text(fields.headline);
  if (headline === undefined) return;
  delete fields.headline;
  const body = text(fields.body);
  if (body === undefined) {
    fields.body = headline;
    note("headline: used as the body");
  } else if (body.startsWith(headline)) {
    note("headline: already the first line of the body");
  } else {
    fields.body = `${headline}\n\n${body}`;
    note("headline: put on the first line of the body");
  }
}

function noteRecord(fields: Fields, note: Note): void {
  headlineIntoBody(fields, note);
  rename(fields, "createdByType", "actorType", note);
  rename(fields, "createdById", "actorId", note);
  drop(fields, ["createdByType", "createdById"], note);
  spell(fields, "actorType", ["person", "agent", "system"], note, WHO);
}

function artifactRecord(fields: Fields, note: Note): void {
  spell(
    fields,
    "artifactKind",
    [
      "plan",
      "plan_review",
      "code_review",
      "visual_review",
      "test_run",
      "commit",
      "historical_verification",
      "pull_request",
      "check_run",
      "screenshot",
      "merge_override",
      "review_evidence_override",
      "merge_approval",
      "other",
    ],
    note,
    { pr: "pull_request" },
  );
  spell(
    fields,
    "verdict",
    ["approved", "changes_required", "na", "lgtm", "lgtm_with_nits", "lgtm_with_followups"],
    note,
    {
      approve: "approved",
      changesrequested: "changes_required",
      requestchanges: "changes_required",
      needschanges: "changes_required",
      approvedwithnits: "lgtm_with_nits",
      notapplicable: "na",
    },
  );
  rename(fields, "actorType", "createdByType", note);
  rename(fields, "actorId", "createdById", note);
  spell(fields, "createdByType", ["person", "agent"], note, WHO);

  const status = entry(STATUS_KINDS, String(fields.artifactKind));
  if (status) {
    spell(fields, "body", status[0], note, status[1]);
    drop(fields, ["headline"], note, "not used: this kind's body is a status");
  } else {
    headlineIntoBody(fields, note);
  }
}

const BLOCKED_ON_TOOL = ["not_granted", "refused", "unknown"] as const;

function record(fields: Fields, caller: Caller, note: Note): void {
  rename(fields, "id", "itemId", note);
  rename(fields, "kind", "artifactKind", note);
  rename(fields, "text", "body", note);
  rename(fields, "content", "body", note);
  spell(fields, "action", ["checkpoint", "note", "artifact", "blocked_on_tool"], note);
  if (fields.action === undefined) {
    if (present(fields.artifactKind)) fields.action = "artifact";
    else if (present(fields.tool) && present(fields.needed)) fields.action = "blocked_on_tool";
    if (fields.action !== undefined) note(`action: filled "${String(fields.action)}"`);
  }

  if (fields.action === "note") noteRecord(fields, note);
  if (fields.action === "artifact") artifactRecord(fields, note);
  if (fields.action === "checkpoint") {
    fillSession(fields, caller, note);
    drop(fields, ["createdByType", "createdById", "actorType", "actorId"], note);
  }
  if (fields.action === "blocked_on_tool") {
    spell(fields, "reason", BLOCKED_ON_TOOL, note);
    drop(fields, ["headline", "createdByType", "createdById"], note);
  }
}

// ── Ownership ────────────────────────────────────────────────────────────

function fillSession(fields: Fields, caller: Caller, note: Note): void {
  if (present(fields.sessionId) || caller.sessionId === undefined) return;
  fields.sessionId = caller.sessionId;
  note("sessionId: filled from the calling session");
}

function claim(fields: Fields, caller: Caller, note: Note): void {
  spell(fields, "holderType", ["person", "agent"], note, WHO);
  spell(
    fields,
    "role",
    ["orchestrator", "builder", "reviewer", "visual_reviewer", "scout", "custom"],
    note,
  );
  if (present(fields.leaseKey)) return;

  fillSession(fields, caller, note);
  if (!present(fields.sessionId)) return;
  // A holder id that is not the session's may be a person's, so its type is
  // the caller's to say.
  if (
    fields.holderType === undefined &&
    (fields.holderId === undefined || fields.holderId === fields.sessionId)
  ) {
    fields.holderType = "agent";
    note('holderType: filled "agent"');
  }
  if (fields.holderType === "agent" && fields.holderId === undefined) {
    fields.holderId = fields.sessionId;
    note("holderId: filled with the session id");
  }
}

/**
 * Everything a release is commonly sent that it has no use for. `holderType`
 * and `holderId` are not here: they say whose claim is meant, so the release
 * checks them against the claim it is about to give up.
 */
const RELEASE_UNUSED = [
  "reason",
  "role",
  "roleCustom",
  "rootSessionId",
  "parentSessionId",
  "machine",
  "pid",
  "branch",
  "worktree",
  "model",
  "effort",
] as const;

function release(fields: Fields, caller: Caller, note: Note): void {
  const key = text(fields.leaseKey);
  if (key !== undefined) {
    try {
      const { sessionId } = decodeLeaseKey(key);
      if (!present(fields.sessionId)) {
        fields.sessionId = sessionId;
        note("sessionId: read from leaseKey");
      }
      // A key naming some other session leaves two answers to "whose claim",
      // so it stays in the call and is refused.
      if (fields.sessionId === sessionId) drop(fields, ["leaseKey"], note);
    } catch {
      if (present(fields.sessionId)) drop(fields, ["leaseKey"], note, "not used: unreadable");
    }
  }
  fillSession(fields, caller, note);
  drop(fields, RELEASE_UNUSED, note);
  spell(fields, "holderType", ["person", "agent"], note, WHO);
  // `force: true` asks to end a claim over its holder, which no release does.
  if (fields.force === false) drop(fields, ["force"], note);
}

function ownership(fields: Fields, caller: Caller, note: Note): void {
  rename(fields, "id", "itemId", note);
  spell(fields, "action", ["claim", "release", "takeover"], note);
  if (fields.action === "claim") claim(fields, caller, note);
  if (fields.action === "release") release(fields, caller, note);
  if (fields.action === "takeover") spell(fields, "holderType", ["person", "agent"], note, WHO);
}

// ── Moving and finishing ─────────────────────────────────────────────────

/** Accepted spellings of the transition fields, by their bare form. */
const TRANSITION_KEYS: Readonly<Record<string, string>> = {
  blockedreason: "blocked_reason",
  blockedontype: "blocked_on_type",
  blockedonperson: "blocked_on_person",
  blockedonpersonid: "blocked_on_person",
  unblockat: "unblock_at",
  pausereason: "pause_reason",
  resumecondition: "resume_condition",
  mergerationale: "merge_rationale",
  mergeproof: "merge_proof",
  skipproof: "skip_proof",
  summary: "summary",
};

/** Item facts people send with a move; the move does not write them. */
const NOT_MOVE_FIELDS = ["branch", "repo", "headline"] as const;

function transitionFields(fields: Fields, note: Note): void {
  if (!isObject(fields.fields)) return;
  const inner: Fields = { ...fields.fields };
  for (const key of Object.keys(inner)) {
    const known = entry(TRANSITION_KEYS, bare(key));
    if (known !== undefined && known !== key) rename(inner, key, known, note);
  }
  for (const key of NOT_MOVE_FIELDS) {
    if (inner[key] === undefined) continue;
    delete inner[key];
    note(`fields.${key}: not applied by a move; set it with update_item`);
  }
  spell(inner, "blocked_on_type", ["person", "external_process", "time"], note, {
    external: "external_process",
    process: "external_process",
  });
  fields.fields = inner;
}

function move(fields: Fields, note: Note): void {
  rename(fields, "itemId", "id", note);
  rename(fields, "state", "to", note);
  spell(fields, "to", STATES, note);
}

function transition(fields: Fields, note: Note): void {
  move(fields, note);
  // A transition field sent beside `fields` rather than inside it.
  for (const key of Object.keys(fields)) {
    const known = entry(TRANSITION_KEYS, bare(key));
    if (known === undefined) continue;
    const inner = isObject(fields.fields) ? fields.fields : {};
    if (inner[known] !== undefined) continue;
    fields.fields = { ...inner, [known]: fields[key] };
    delete fields[key];
    note(`${key}: moved into fields.${known}`);
  }
  transitionFields(fields, note);
}

const SUMMARY_KEYS = [
  "shipped",
  "not_done",
  "user_facing",
  "what_to_test",
  "how_verified",
  "watch_for",
  "decision",
] as const;

/** A parenthesised issue, PR or section number: removable without losing a word. */
const ASIDE =
  /\s*[([](?:see |in |fixes |closes )?(?:#\d+|PR[- ]?\d+|§[\d.]+[a-z]?)(?:\s*,\s*(?:#\d+|PR-\d+))*[)\]]/gi;

function stripAsides(value: unknown, note: Note, where: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => stripAsides(entry, note, where));
  if (isObject(value) && typeof value.text === "string") {
    return { ...value, text: stripAsides(value.text, note, where) };
  }
  if (typeof value !== "string") return value;
  const stripped = value.replace(ASIDE, "");
  if (stripped !== value) note(`summary.${where}: took out a bracketed reference number`);
  return stripped;
}

/**
 * Splits prose into at most three what-to-test entries that fit the cap, on
 * sentence ends. Prose that cannot be split that way stays whole, and the
 * summary check says how far over it is.
 */
function asSteps(prose: string): { text: string }[] {
  const steps: string[] = [];
  for (const sentence of prose.split(/(?<=[.!?;])\s+/)) {
    const last = steps.at(-1);
    if (last !== undefined && last.length + sentence.length < 240) {
      steps[steps.length - 1] = `${last} ${sentence}`;
    } else steps.push(sentence);
  }
  return (steps.length <= 3 ? steps : [prose]).map((step) => ({ text: step }));
}

function summary(given: Fields, to: unknown, note: Note): Fields {
  const s: Fields = { ...given };
  for (const key of Object.keys(s)) {
    const known = SUMMARY_KEYS.find((candidate) => bare(candidate) === bare(key));
    if (known !== undefined && known !== key) rename(s, key, known, note);
  }
  for (const key of ["shipped", "watch_for", "what_to_test", "not_done"]) {
    if (typeof s[key] !== "string") continue;
    s[key] = [s[key]];
    note(`summary.${key}: read as a list`);
  }
  if (Array.isArray(s.what_to_test) && s.what_to_test.some((e) => typeof e === "string")) {
    s.what_to_test = s.what_to_test.map((e) => (typeof e === "string" ? { text: e } : e));
    note("summary.what_to_test: read each line as an entry");
  }
  const wrapped = (e: unknown): e is { text: string } => isObject(e) && typeof e.text === "string";
  if (Array.isArray(s.watch_for) && s.watch_for.some(wrapped)) {
    s.watch_for = s.watch_for.map((e) => (wrapped(e) ? e.text : e));
    note("summary.watch_for: read as plain lines");
  }
  if (s.user_facing === "true" || s.user_facing === "false") {
    note(`summary.user_facing: read "${s.user_facing}" as ${s.user_facing}`);
    s.user_facing = s.user_facing === "true";
  }

  const delivery = to === "merged" || to === "research_done";
  for (const key of ["not_done", "watch_for", ...(delivery ? [] : ["shipped"])]) {
    if (s[key] !== undefined && s[key] !== null) continue;
    s[key] = [];
    note(`summary.${key}: filled empty`);
  }
  if (delivery && present(s.decision) && Array.isArray(s.shipped) && s.shipped.length > 0) {
    drop(s, ["decision"], note, "not used: it is only for wont_do and cancelled");
  }

  const steps = Array.isArray(s.what_to_test) && s.what_to_test.length > 0 ? s.what_to_test : null;
  const checked = text(s.how_verified);
  if (s.user_facing === undefined && (steps === null) !== (checked === undefined)) {
    s.user_facing = steps !== null;
    note(`summary.user_facing: filled ${String(s.user_facing)}`);
  }
  if (s.user_facing === true && checked !== undefined) {
    delete s.how_verified;
    if (steps === null) {
      s.what_to_test = asSteps(checked);
      note("summary.how_verified: recorded as what_to_test, since this is user facing");
    } else {
      note("summary.how_verified: not used, since this is user facing");
    }
  }
  if (s.user_facing === false && steps !== null) {
    delete s.what_to_test;
    const joined = steps.map((e) => (isObject(e) ? String(e.text) : String(e))).join(" ");
    if (checked === undefined) {
      s.how_verified = joined;
      note("summary.what_to_test: recorded as how_verified, since this is not user facing");
    } else {
      note("summary.what_to_test: not used, since this is not user facing");
    }
  }

  for (const key of ["shipped", "not_done", "what_to_test", "watch_for", "decision"]) {
    if (s[key] !== undefined) s[key] = stripAsides(s[key], note, key);
  }
  return s;
}

function complete(fields: Fields, note: Note): void {
  move(fields, note);
  // Summary fields sent beside `summary` rather than inside it.
  if (fields.summary === undefined) {
    const loose = Object.keys(fields).filter((key) =>
      SUMMARY_KEYS.some((candidate) => bare(candidate) === bare(key)),
    );
    if (loose.length > 0) {
      fields.summary = Object.fromEntries(loose.map((key) => [key, fields[key]]));
      for (const key of loose) delete fields[key];
      note(`${loose.join(", ")}: moved into summary`);
    }
  }
  if (isObject(fields.summary)) fields.summary = summary(fields.summary, fields.to, note);
  transitionFields(fields, note);
}

// ── Dispatch ─────────────────────────────────────────────────────────────

type Rule = (fields: Fields, caller: Caller, note: Note) => void;

const RULES: Readonly<Record<string, Rule>> = {
  create_work: (fields, _caller, note) => {
    create(fields, note);
    createWork(fields, note);
  },
  create_project: (fields, _caller, note) => create(fields, note),
  create_task: (fields, _caller, note) => create(fields, note),
  create_subtask: (fields, _caller, note) => create(fields, note),
  create_item: (fields, _caller, note) => create(fields, note),
  record,
  record_artifact: (fields, _caller, note) => artifactRecord(fields, note),
  note: (fields, _caller, note) => noteRecord(fields, note),
  checkpoint: fillSession,
  ownership,
  claim,
  release,
  transition_item: (fields, _caller, note) => transition(fields, note),
  complete_item: (fields, _caller, note) => complete(fields, note),
};

export function normaliseInput(operation: string, raw: unknown, caller: Caller): Normalised {
  const filled: string[] = [];
  const rule = entry(RULES, operation);
  if (rule === undefined || !isObject(raw)) return { input: raw, filled };

  const fields: Fields = { ...raw };
  rule(fields, caller, (line) => filled.push(line));
  return { input: fields, filled };
}

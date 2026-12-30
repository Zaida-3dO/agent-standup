// The command table: `<noun> <verb>`, and the aliases that resolve into it
// (SCHEMA.md §20).
//
// **A command is a name and an input builder, never a transport.** Each
// entry says which service operation it calls and how to turn the parsed
// words and flags into that operation's input — and then stops. It does not
// know whether it will run in-process or over the API, which is the property
// that makes "one set of command implementations sits above both" true
// rather than aspirational: there is no place in an entry below for a
// binding-specific branch to be written.
//
// **Aliases resolve to the same operation, so nothing downstream sees them**
// (§20). They are entries in a table mapping alias → canonical
// `<noun> <verb>`, resolved before lookup, so an aliased command and its long
// form produce the identical `CommandMatch` — not merely an equivalent one.
import { malformed, type ErrorEnvelope } from "./envelope";
import { booleanFlag, numericFlag, stringFlag, type ParsedArgs } from "./args";
import { GLOBAL_FLAGS } from "./flags";
import { ADMIN_COMMANDS } from "./commands-admin";
import { OWNERSHIP_ALIASES, OWNERSHIP_COMMANDS } from "./commands-ownership";
import { CONFIG_COMMANDS } from "./config-command"; // row #83 — `standup config`
import { BACKFILL_COMMANDS } from "./commands-backfill";
import { ARTIFACT_COMMANDS } from "./commands-artifacts"; // row #98 — artifact writes
import { LOOP_COMMANDS } from "./commands-loops"; // row #100 - open-loop writes
import { SESSION_COMMANDS } from "./commands-sessions";
import { CREW_COMMANDS } from "./commands-crew"; // MILESTONES #64 — `standup crew wait`
import { USAGE_COMMANDS } from "./commands-usage";
import { SCORING_COMMANDS } from "./commands-scoring"; // the `score` noun — run and intervention scoring
import { INTERVENTION_COMMANDS } from "./commands-interventions"; // row #128 — the `intervention` noun

/** What building an input produced. */
export type InputResult =
  | { readonly ok: true; readonly input: unknown }
  | { readonly ok: false; readonly envelope: ErrorEnvelope };

/** One `<noun> <verb>` command. */
export interface CommandSpec {
  readonly noun: string;
  readonly verb: string;
  /** The registered service operation this calls. */
  readonly operation: string;
  /** One line, as `--help` reads it. */
  readonly summary: string;
  /**
   * Turns the words after `<noun> <verb>` and the flags into the
   * operation's input. Refuses only what it can tell is wrong without the
   * schema — a missing positional argument. **Field validation is not done
   * here**: the operation's own schema is the single place input is
   * validated (SCHEMA.md §22, "every adapter parses the same schema through
   * the same call"), so re-checking a field here would create a second
   * rejection this adapter could produce that no other adapter would.
   */
  readonly buildInput: (rest: readonly string[], flags: ParsedArgs["flags"]) => InputResult;
}

/**
 * Collects the value-carrying flags into an operation input.
 *
 * `consumed` names flags a command has already read for itself — a boolean
 * switch such as `--all`, which this function would otherwise refuse as a
 * flag missing its value. Passing the name here rather than pre-stripping
 * the flag object keeps the "which flags did this command handle?" answer
 * in the command entry, where it is readable, instead of in a discarded
 * destructuring.
 */
function flagsToInput(flags: ParsedArgs["flags"], consumed: readonly string[] = []): InputResult {
  const input: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(flags)) {
    if (GLOBAL_FLAGS.has(name)) continue;
    if (consumed.includes(name)) continue;
    if (value === true) {
      return { ok: false, envelope: malformed(`--${name} needs a value.`, [name]) };
    }
    input[name] = value;
  }
  return { ok: true, input };
}

/**
 * Reads a flag carrying a JSON-encoded value — row #81's answer for the one
 * shape `flagsToInput` above cannot express: a nested object, such as the
 * guard-required `fields` on a transition or the summary a completion
 * requires. Refusing invalid JSON here is the same kind of thing this
 * file's header calls out as fair to check without the schema — a string
 * that is not JSON at all is not a question the operation's schema could
 * ever be asked to answer.
 */
function jsonFlag(
  flags: ParsedArgs["flags"],
  name: string,
): { ok: true; value?: unknown } | { ok: false; envelope: ErrorEnvelope } {
  const raw = stringFlag(flags, name);
  if (!raw.ok) return raw;
  if (raw.value === undefined) return { ok: true };
  try {
    return { ok: true, value: JSON.parse(raw.value) };
  } catch {
    return { ok: false, envelope: malformed(`--${name} must be valid JSON.`, [name]) };
  }
}

/**
 * The commands this row ships.
 *
 * Row #79 is the foundation: the entry point, the dispatch, the bindings and
 * the envelope. The item verbs below exist because a dispatcher with nothing
 * to dispatch cannot be tested — `item get`, `item list` and `item create`
 * are the three that the service layer already has operations for, so they
 * are real end to end. **Rows #81–#83 own the rest** (`item transition`,
 * `item complete`, ownership, `standup config`); they add entries here and
 * inherit the dispatch, the bindings, the envelope and the exit codes
 * without touching either binding.
 */
export const COMMANDS: readonly CommandSpec[] = Object.freeze([
  {
    noun: "item",
    verb: "get",
    operation: "get_item",
    summary:
      "Show one item — id, title, state, headline and the latest checkpoint's headline; --full for the whole record, --detail for that plus its subtasks, artifacts, history and assignments.",
    /**
     * `--full` is the command line's spelling of the `full` opt-in
     * (MILESTONES.md #107) — a bare switch, for the same reason `--all` is
     * on `item list`: `--full true` is not a thing anyone types. It goes
     * through `booleanFlag` rather than `flagsToInput`, which refuses a
     * valueless flag outright.
     *
     * ── Why the deepest read is `--detail` and not `--full detail` ──────
     *
     * The operation's `full` takes three values, and the obvious spelling
     * of the third would be `--full detail`. The flag parser cannot carry
     * it: `booleanFlag` refuses a flag given a value and `stringFlag`
     * refuses a bare one, so a single `--full` cannot be both. Teaching one
     * command a valued `--full` would mean bending a convention `args.ts`
     * states for the flag set as a whole, trading a local convenience for a
     * surface-wide inconsistency — and `--detail` reads better as English
     * besides.
     *
     * So this is purely additive: `--full` keeps meaning the item row, and
     * no existing invocation changes meaning. The two are mutually
     * exclusive and sending both is refused by name rather than one
     * silently winning, because which one won would be a coin-flip the
     * person could not predict from the command they typed.
     */
    buildInput: (rest, flags) => {
      const id = rest[0];
      if (id === undefined) {
        return { ok: false, envelope: malformed("`standup item get` needs an item id.", ["id"]) };
      }
      const full = booleanFlag(flags, "full");
      if (!full.ok) return full;
      const detail = booleanFlag(flags, "detail");
      if (!detail.ok) return detail;
      if (full.value && detail.value) {
        return {
          ok: false,
          envelope: malformed(
            "`--full` and `--detail` ask for different depths and cannot be combined. " +
              "Use `--full` for the item row, or `--detail` for the row plus its subtasks, " +
              "artifacts, history and assignments.",
            ["full", "detail"],
          ),
        };
      }
      return { ok: true, input: { id, full: detail.value ? "detail" : full.value } };
    },
  },
  {
    noun: "item",
    verb: "search",
    operation: "search",
    summary:
      "Find items by text in their title, headline or body, best match first. Searches every state including finished work — --open-only excludes it.",
    /**
     * The query is a positional argument rather than a flag, because it is
     * the whole point of the command and `standup item search hook script`
     * is how anyone would type it. The words are rejoined with single
     * spaces: a shell splits an unquoted phrase into several arguments, and
     * refusing everything past the first would make the quoting mandatory
     * for the most ordinary use of the verb.
     */
    buildInput: (rest, flags) => {
      const query = rest.join(" ").trim();
      if (query === "") {
        return {
          ok: false,
          envelope: malformed("`standup item search` needs something to search for.", ["query"]),
        };
      }
      // `--open-only` is the command line's spelling of `openOnly` — a bare
      // switch, for the same reason `--all` is on `item list`, and declared
      // consumed so it does not also arrive as a valueless flag that
      // `flagsToInput` would refuse.
      const openOnly = booleanFlag(flags, "open-only");
      if (!openOnly.ok) return openOnly;
      // `--limit` names a `z.number()` field, and a flag is always a string.
      // Declared consumed so the converted number is the only `limit` that
      // reaches the operation, rather than being overwritten by the raw
      // string `flagsToInput` would otherwise carry through.
      const limit = numericFlag(flags, "limit");
      if (!limit.ok) return limit;
      const built = flagsToInput(flags, ["open-only", "limit"]);
      if (!built.ok) return built;
      return {
        ok: true,
        input: {
          ...(built.input as Record<string, unknown>),
          query,
          openOnly: openOnly.value,
          ...(limit.value === undefined ? {} : { limit: limit.value }),
        },
      };
    },
  },
  {
    noun: "item",
    verb: "list",
    operation: "list_items",
    summary:
      "List items, filtered by state, priority, area, repo or parent. Returns id, title, state and headline; --full for whole records. Finished work is excluded by default; --all includes it.",
    /**
     * `--all` is the command line's spelling of `includeTerminal`
     * (MILESTONES.md #103) — a bare flag, because that is what a switch
     * looks like here and `--include-terminal true` is not a thing anyone
     * would type. It cannot go through `flagsToInput`, which refuses a
     * valueless flag outright ("--all needs a value"), so this verb builds
     * its own input: `booleanFlag` for the switch, `flagsToInput` for
     * everything else, with `--all` declared consumed so it does not arrive
     * at the operation twice under two names.
     */
    buildInput: (_rest, flags) => {
      const all = booleanFlag(flags, "all");
      if (!all.ok) return all;
      // `--full` is the same shape of switch, and declared consumed for the
      // same reason: `flagsToInput` refuses a valueless flag, and letting it
      // through would send `full` to the operation twice under two spellings.
      const full = booleanFlag(flags, "full");
      if (!full.ok) return full;
      // Same as `item search`: `limit` is a `z.number()` field and a flag is
      // always a string, so it converts here and is declared consumed.
      const limit = numericFlag(flags, "limit");
      if (!limit.ok) return limit;
      const built = flagsToInput(flags, ["all", "full", "limit"]);
      if (!built.ok) return built;
      return {
        ok: true,
        input: {
          ...(built.input as Record<string, unknown>),
          includeTerminal: all.value,
          full: full.value,
          ...(limit.value === undefined ? {} : { limit: limit.value }),
        },
      };
    },
  },
  {
    noun: "item",
    verb: "stale",
    operation: "get_stale_candidates",
    summary:
      "List open rows that another row's recorded work already named — the check that catches a stale row before a crew is dispatched onto it. Reports evidence and closes nothing. --include-unlanded also shows rows named only by a plan or a review.",
    /**
     * `--include-unlanded` is a bare switch, so it cannot go through
     * `flagsToInput` (which refuses a valueless flag), and `--limit` is a
     * `z.number()` field where a flag is always a string. Both are built
     * here and declared consumed so neither reaches the operation twice
     * under two spellings — the same shape `item list` uses for `--all`.
     */
    buildInput: (_rest, flags) => {
      const includeUnlanded = booleanFlag(flags, "include-unlanded");
      if (!includeUnlanded.ok) return includeUnlanded;
      const limit = numericFlag(flags, "limit");
      if (!limit.ok) return limit;
      const built = flagsToInput(flags, ["include-unlanded", "limit"]);
      if (!built.ok) return built;
      return {
        ok: true,
        input: {
          ...(built.input as Record<string, unknown>),
          includeUnlanded: includeUnlanded.value,
          ...(limit.value === undefined ? {} : { limit: limit.value }),
        },
      };
    },
  },
  // ── Structural repair: `archive`, `restore`, `retype` ─────────────────
  //
  // The three operations waived off both MCP transports
  // (`../adapters/waivers.ts`), because structural repair is rare,
  // person-driven surgery rather than something an agent reaches for
  // mid-task. Each of those waivers says "reach it over HTTP or the command
  // line" — **these verbs are what makes that sentence true.** Until they
  // existed the promise named a door that was not there, and the only way in
  // was a hand-rolled HTTP request with a JSON body, which for `item
  // archive` meant hand-writing the operation with the most preconditions in
  // the registry.
  //
  // Build the door the waiver claims, then waive: the pattern `c8d4cc5` set
  // for `wait_for_crew` and `commands-admin.ts` for `update_person`.
  //
  // The id is a positional on all three, not a flag. It is the one argument
  // every invocation has and the thing the sentence is *about* — `standup
  // item archive <id> --reason "..."` is how anyone would type it, and the
  // same shape `item get` already uses.
  {
    noun: "item",
    verb: "archive",
    operation: "delete_item",
    summary:
      "Remove an item from every ordinary read, for a row that should never have existed — a duplicate, or one created by accident. Requires --reason of at least 20 characters, which must not describe a cancellation; use `item move <id> cancelled` for work that was real and is not being done. --supersededById names the surviving replacement. Refuses while things point at it unless --acknowledge-references.",
    /**
     * `--acknowledge-references` is a bare switch and the schema defaults it
     * to false, so it is read with `booleanFlag` and only sent when the
     * caller passed it — the shape `project repair` uses for `--apply`.
     * Stamping `false` here would overwrite the schema's own default with
     * the same value by a longer route and hide which side decides the
     * absent case.
     *
     * `--reason` is deliberately NOT checked here, neither for presence nor
     * for length nor for cancellation wording. This file's header: field
     * validation belongs to the operation's schema, the single place input
     * is validated, so re-checking here would create a rejection this
     * adapter produces that no other adapter would — and the conformance
     * suite compares adapters on exactly that.
     */
    buildInput: (rest, flags) => {
      const id = rest[0];
      if (id === undefined) {
        return {
          ok: false,
          envelope: malformed("`standup item archive` needs an item id.", ["id"]),
        };
      }
      const acknowledgeReferences = booleanFlag(flags, "acknowledge-references");
      if (!acknowledgeReferences.ok) return acknowledgeReferences;
      const built = flagsToInput(flags, ["acknowledge-references"]);
      if (!built.ok) return built;
      return {
        ok: true,
        input: {
          ...(built.input as Record<string, unknown>),
          id,
          ...(acknowledgeReferences.value === true ? { acknowledgeReferences: true } : {}),
        },
      };
    },
  },
  {
    noun: "item",
    verb: "restore",
    operation: "restore_item",
    summary:
      "Bring an archived item back into every ordinary read. Refuses a row that was archived in favour of another — restoring it un-makes that judgement and puts two rows for one piece of work back on the board — unless --acknowledge-superseded says the caller looked at both and meant it.",
    buildInput: (rest, flags) => {
      const id = rest[0];
      if (id === undefined) {
        return {
          ok: false,
          envelope: malformed("`standup item restore` needs an item id.", ["id"]),
        };
      }
      const acknowledgeSuperseded = booleanFlag(flags, "acknowledge-superseded");
      if (!acknowledgeSuperseded.ok) return acknowledgeSuperseded;
      const built = flagsToInput(flags, ["acknowledge-superseded"]);
      if (!built.ok) return built;
      return {
        ok: true,
        input: {
          ...(built.input as Record<string, unknown>),
          id,
          ...(acknowledgeSuperseded.value === true ? { acknowledgeSuperseded: true } : {}),
        },
      };
    },
  },
  {
    noun: "item",
    verb: "retype",
    operation: "retype_to_task",
    summary:
      "Turn a childless project into a task under --projectId (a real project id; the Inbox takes no new work and is refused) — the fix for a row created with no parent and therefore no state of its own. Leaves state alone. --full returns the whole row rather than the slim default.",
    buildInput: (rest, flags) => {
      const id = rest[0];
      if (id === undefined) {
        return {
          ok: false,
          envelope: malformed("`standup item retype` needs an item id.", ["id"]),
        };
      }
      const full = booleanFlag(flags, "full");
      if (!full.ok) return full;
      const built = flagsToInput(flags, ["full"]);
      if (!built.ok) return built;
      return {
        ok: true,
        input: {
          ...(built.input as Record<string, unknown>),
          id,
          ...(full.value === true ? { full: true } : {}),
        },
      };
    },
  },
  {
    noun: "item",
    verb: "create",
    operation: "create_item",
    summary:
      "Deprecated — use `project create`, `task create` or `subtask create`. Creates an item whose kind is inferred from --parentId.",
    buildInput: (_rest, flags) => flagsToInput(flags),
  },
  // The three explicit creates, one noun each. A separate noun rather than
  // `item create --kind project`: a `--kind` flag would be a value the
  // operation would then have to reconcile against the parent it was given,
  // which is the ambiguity these commands exist to remove. The noun *is* the
  // kind, so there is nothing to reconcile.
  //
  // The parent goes through `flagsToInput` like every other field rather
  // than being read as a positional. It is required, but requiredness is the
  // operation's schema's to enforce (this file's header: "Field validation
  // is not done here"), and a positional would produce a second rejection
  // this adapter could give that no other adapter would.
  {
    noun: "project",
    verb: "create",
    operation: "create_project",
    summary:
      "Create a project — a root container for tasks. A project has no state of its own and cannot be transitioned.",
    buildInput: (_rest, flags) => flagsToInput(flags),
  },
  // `repair`, not `repair-stuck` — the noun already says what is being
  // repaired, and the hyphenated form would have been a pseudo-verb of
  // exactly the kind this PR retires elsewhere.
  //
  // `--apply` is a bare switch and the operation defaults it to false, so
  // the command reports what it WOULD change unless asked to change it. It
  // is read with `booleanFlag` and only sent when true: stamping `false`
  // here would overwrite the schema's own default with the same value by a
  // longer route, and hide which side decides the absent case.
  {
    noun: "project",
    verb: "repair",
    operation: "repair_stuck_projects",
    summary:
      "Report tasks under a project that are finished but left the project looking unfinished, and with --apply, fix them. --projectId is required; without --apply nothing is written.",
    buildInput: (_rest, flags) => {
      const apply = booleanFlag(flags, "apply");
      if (!apply.ok) return apply;
      const built = flagsToInput(flags, ["apply"]);
      if (!built.ok) return built;
      const input = built.input as Record<string, unknown>;
      return { ok: true, input: apply.value ? { ...input, apply: true } : input };
    },
  },
  {
    noun: "task",
    verb: "create",
    operation: "create_task",
    summary:
      "Create a task under a project. --projectId is required; pass the id of a real project (the Inbox takes no new work and is refused).",
    buildInput: (_rest, flags) => flagsToInput(flags),
  },
  {
    noun: "subtask",
    verb: "create",
    operation: "create_subtask",
    summary:
      "Create a subtask under a task. --taskId is required and must name a task, not a project.",
    buildInput: (_rest, flags) => flagsToInput(flags),
  },
  {
    noun: "item",
    verb: "update",
    operation: "update_item",
    summary: "Edit an item's non-state fields.",
    buildInput: (rest, flags) => {
      const id = rest[0];
      if (id === undefined) {
        return {
          ok: false,
          envelope: malformed("`standup item update` needs an item id.", ["id"]),
        };
      }
      const built = flagsToInput(flags);
      if (!built.ok) return built;
      return { ok: true, input: { id, ...(built.input as Record<string, unknown>) } };
    },
  },
  {
    noun: "item",
    verb: "transition",
    operation: "transition_item",
    summary:
      "Move an item to a new state. --dry-run previews the outcome, including a rejection, without writing (routes to the service layer's rehearsal mode — MILESTONES.md #27).",
    buildInput: (rest, flags) => {
      const id = rest[0];
      if (id === undefined) {
        return {
          ok: false,
          envelope: malformed("`standup item transition` needs an item id.", ["id"]),
        };
      }
      const to = stringFlag(flags, "to");
      if (!to.ok) return to;
      if (to.value === undefined) {
        return { ok: false, envelope: malformed("`standup item transition` needs --to.", ["to"]) };
      }
      const dryRun = booleanFlag(flags, "dry-run");
      if (!dryRun.ok) return dryRun;
      const fields = jsonFlag(flags, "fields");
      if (!fields.ok) return fields;

      const input: Record<string, unknown> = { id, to: to.value, dryRun: dryRun.value };
      if (fields.value !== undefined) input.fields = fields.value;
      return { ok: true, input };
    },
  },
  {
    noun: "item",
    verb: "complete",
    operation: "complete_item",
    summary: "Finish an item: move it into a completed state and record the closing summary.",
    buildInput: (rest, flags) => {
      const id = rest[0];
      if (id === undefined) {
        return {
          ok: false,
          envelope: malformed("`standup item complete` needs an item id.", ["id"]),
        };
      }
      const to = stringFlag(flags, "to");
      if (!to.ok) return to;
      if (to.value === undefined) {
        return { ok: false, envelope: malformed("`standup item complete` needs --to.", ["to"]) };
      }
      const summary = jsonFlag(flags, "summary");
      if (!summary.ok) return summary;
      if (summary.value === undefined) {
        return {
          ok: false,
          envelope: malformed("`standup item complete` needs --summary (JSON).", ["summary"]),
        };
      }
      const fields = jsonFlag(flags, "fields");
      if (!fields.ok) return fields;

      const input: Record<string, unknown> = { id, to: to.value, summary: summary.value };
      if (fields.value !== undefined) input.fields = fields.value;
      return { ok: true, input };
    },
  },
  {
    noun: "service",
    verb: "info",
    operation: "service_info",
    summary: "What this build exposes, and the limits a caller has to respect.",
    // Was `noInput`, so `--kind` — the operation's own `kind: z.enum(["read",
    // "write"]).optional()`, "Restrict the catalogue to one kind" — could
    // never reach the operation: this is the CLI's only surface for
    // `service_info` (no HTTP route, waived off MCP), so the field was
    // unreachable everywhere. `flagsToInput` is the same generic
    // flag-passthrough every other single-field command here uses; there is
    // no positional argument to consume first.
    buildInput: (_rest, flags) => flagsToInput(flags),
  },
  // MILESTONES.md #92 — repo/area/machine/account/person nouns. Kept in their own
  // module (./commands-admin.ts) and appended here as a single spread, per
  // that module's own header, so concurrent CLI rows landing entries above
  // never conflict with this one.
  ...ADMIN_COMMANDS,
  ...OWNERSHIP_COMMANDS,
  ...CONFIG_COMMANDS, // row #83 — `standup config`
  ...BACKFILL_COMMANDS, // the one-time bulk load (docs/plans/BACKFILL.md)
  ...ARTIFACT_COMMANDS, // row #98 — artifact writes
  ...LOOP_COMMANDS, // row #100 - open-loop writes
  ...SESSION_COMMANDS, // the registration handshake (MILESTONES.md #43, SCHEMA.md §21)
  // The wait (MILESTONES.md #64). The command line is the *only* adapter that
  // serves it — §18 keeps it off MCP because only a shell call can be
  // backgrounded, which makes this entry the feature's sole agent-facing door.
  ...CREW_COMMANDS,
  ...USAGE_COMMANDS,
  ...SCORING_COMMANDS, // the `score` noun — run and intervention scoring
  ...INTERVENTION_COMMANDS, // row #128 — the `intervention` noun
]);

/**
 * The short alias list, covering "the commands used constantly" (§20).
 *
 * Each maps one word onto a `<noun> <verb>` pair. They are resolved *into*
 * the table above rather than being entries of their own, so an alias can
 * never drift from the command it abbreviates: there is only one
 * implementation, and the alias is a rewrite of the words before lookup.
 */
// There is deliberately no `new` alias. It pointed at `item create`, which
// calls `create_item` — the operation that infers what kind of thing to make
// from whether a parent was supplied, and which is deprecated for exactly
// that reason. An alias is the shortest possible spelling, so it was the
// easiest route to the one verb a caller should not reach for: the three
// explicit creates (`project create`, `task create`, `subtask create`) each
// say what they make, and a caller that states its intent gets a refusal
// naming the missing field rather than a silent guess.
export const ALIASES: Readonly<Record<string, readonly [string, string]>> = Object.freeze({
  ls: ["item", "list"],
  show: ["item", "get"],
  ...OWNERSHIP_ALIASES,
});

/** A resolved command, plus the words left over for it. */
export interface CommandMatch {
  readonly command: CommandSpec;
  readonly rest: readonly string[];
  /** The alias typed, if one was. Reported by `--json`; never branched on. */
  readonly viaAlias?: string;
}

export type LookupResult =
  | { readonly ok: true; readonly match: CommandMatch }
  | { readonly ok: false; readonly envelope: ErrorEnvelope };

/** Every noun in the table, sorted, for a help line. */
export function nouns(): readonly string[] {
  return [...new Set(COMMANDS.map((command) => command.noun))].sort();
}

/** Every verb registered under one noun, sorted. */
export function verbsFor(noun: string): readonly string[] {
  return COMMANDS.filter((command) => command.noun === noun)
    .map((command) => command.verb)
    .sort();
}

/**
 * Resolves words into a command.
 *
 * The order is the design: an alias is rewritten into `<noun> <verb>` first,
 * and then exactly one lookup runs. A dispatcher that checked the alias
 * table *after* failing the command lookup would diverge the moment an alias
 * shared a name with a noun, because the two paths would then both be
 * reachable for the same input — while behaving identically for every input
 * where they do not collide, which is what makes it the wrong order to pick
 * by testing.
 */
export function lookupCommand(words: readonly string[]): LookupResult {
  const first = words[0];
  if (first === undefined) {
    return {
      ok: false,
      envelope: malformed(
        `Nothing to do. Usage: standup <noun> <verb>. Nouns: ${nouns().join(", ")}.`,
      ),
    };
  }

  const alias = ALIASES[first];
  const [noun, verb, rest, viaAlias] = alias
    ? [alias[0], alias[1], words.slice(1), first]
    : [first, words[1], words.slice(2), undefined];

  const known = COMMANDS.filter((command) => command.noun === noun);
  if (known.length === 0) {
    return {
      ok: false,
      envelope: malformed(`No such noun: ${noun}. Nouns: ${nouns().join(", ")}.`, ["noun"]),
    };
  }

  if (verb === undefined) {
    return {
      ok: false,
      envelope: malformed(
        `\`standup ${noun}\` needs a verb. Verbs: ${verbsFor(noun).join(", ")}.`,
        ["verb"],
      ),
    };
  }

  const command = known.find((candidate) => candidate.verb === verb);
  if (!command) {
    return {
      ok: false,
      envelope: malformed(
        `No such verb for ${noun}: ${verb}. Verbs: ${verbsFor(noun).join(", ")}.`,
        ["verb"],
      ),
    };
  }

  return {
    ok: true,
    match: { command, rest, ...(viaAlias === undefined ? {} : { viaAlias }) },
  };
}

/** Reads the global identity flags, refusing a bare `--as` or `--session`. */
export function identityFlags(
  flags: ParsedArgs["flags"],
):
  | { ok: true; as?: string; session?: string; url?: string }
  | { ok: false; envelope: ErrorEnvelope } {
  const as = stringFlag(flags, "as");
  if (!as.ok) return as;
  const session = stringFlag(flags, "session");
  if (!session.ok) return session;
  const url = stringFlag(flags, "url");
  if (!url.ok) return url;
  return {
    ok: true,
    ...(as.value === undefined ? {} : { as: as.value }),
    ...(session.value === undefined ? {} : { session: session.value }),
    ...(url.value === undefined ? {} : { url: url.value }),
  };
}

// Adapter waivers — the one reviewed file SCHEMA.md §22 asks for.
//
// §22's fourth conformance assertion is adapter completeness: every
// operation an adapter exposes maps to a registered service operation, and
// **any it deliberately does not expose carries a written waiver**. This is
// where those waivers live, with a reason each, so a gap is a decision on
// record rather than something a reader has to infer from an absence.
//
// **Waivers are bounded by construction, not by review attention.** §22
// states the bound: *no operation any registered guard can reject may be
// waived by an adapter that exposes any write operation* — otherwise an
// adapter could decline to expose the operations that are hard to get right
// and pass the comparison assertions vacuously. Every entry below has to
// satisfy that, and the reason field is where the argument is made.
//
// **A waiver can also be wrong for a reason §22's bound does not catch.** The
// bound asks whether a *guard* loses coverage. It does not ask whether the
// operation is the remedy a guard's own refusal text tells an agent to
// perform. Three operations were waived from an MCP transport under a
// sentence that reads as obviously right and was right for none of them —
// two under "structural repair — person-driven surgery", one under "a
// user-interface read":
//
//   - `reparent_item`. `deferral.follow_up_must_be_blocked` refuses a
//     completion whose follow-up is parented underneath the work and ends
//     "Move it to the same parent as this item." Only `reparent_item`
//     performs that move.
//   - `takeover`. `claims.one_crew_per_item` refuses a claim on a held item
//     and ends "Take it over through supersession rather than claiming
//     alongside it." Only `takeover` performs that.
//   - `get_item_history`. A third instance, found the same way and removed
//     for the same reason. It was waived as "a user-interface read" backing
//     the Activity tab, and the operative half of that reason was simply
//     false: it claimed "an agent asks about its own work with get_item,
//     my_work and progress_report", and none of those three returns the
//     body text of a note or a checkpoint for an arbitrary item. So when
//     the response-size guard refused `get_item_detail` on a long-lived
//     item, the only call that could still reach that item's notes was off
//     the caller's surface. Two separate sessions reported it: one tried
//     six routes and found nothing, another lost a spec it had written
//     into a note. Un-waived here, which is what lets the refusal advice
//     in `response-size.ts` name it as a remedy at all — `advice.ts`'s
//     `unreachable` check fails the build on advice naming a waived tool,
//     so the waiver and the advice are now coupled in the build rather
//     than by anyone remembering.
//
// In every case the refusal is raised by an operation MCP *does* expose
// (`complete_item`, `claim`, `get_item_detail`), so the audience for the
// prescribing sentence is an agent on the MCP surface. The waivers therefore left registered
// guards instructing an agent to do the one thing its surface could not do
// — and the costs were different in kind each time, which is why no one of
// them was caught by another's absence. The `reparent_item` gap stranded an item
// and every follow-up beneath it below any terminal state reachable by an
// agent. The `takeover` gap sent two separate sessions hunting for a tool
// named "supersession", and both independently settled on calling `release`
// on the dead holder — an undocumented answer arrived at by guesswork, which
// one of them noted came close to a plausible-looking wrong call on the
// operation that decides ownership.
//
// Structural repair stopped being rare the moment a guard started
// prescribing it. The remediation test below is what makes this class of
// mistake fail rather than needing to be noticed.

import { ADAPTER_NAMES, type AdapterName } from "./registry";

export interface AdapterWaiver {
  readonly adapter: AdapterName;
  /** The operation this adapter deliberately does not expose. */
  readonly operation: string;
  /** Why. Printed in the conformance summary — a waiver with no argument is not one. */
  readonly reason: string;
}

/**
 * Every waiver, in one place.
 *
 * The MCP adapters waive `backfill` for a reason that is about MCP
 * specifically rather than about backfill being awkward: an MCP tool list
 * is sent to a model **on every session**, so every registered tool spends
 * context whether or not it is ever called. A one-shot bulk-import tool
 * that is disabled during normal operation would spend that budget
 * permanently to be callable during a window measured in minutes. HTTP and
 * the command line have no equivalent per-session cost — a route or a verb
 * that nobody invokes costs nothing — so they expose it.
 *
 * **Why this is a legal waiver under §22's bound.** The bound forbids
 * waiving an operation *a registered guard can reject*. `backfill` cannot
 * be rejected by a registered guard: it refuses a closed window with
 * `forbidden` and a malformed payload with `invalid_input`, and every
 * validation it performs is on its own schema (see `contract.ts`'s
 * `defaultArea`, which is validated there precisely so the area resolver's
 * guard can never fire inside this operation). So no guard-coverage case
 * is lost by MCP not exposing it, which is exactly what the bound protects.
 */
export const ADAPTER_WAIVERS: readonly AdapterWaiver[] = Object.freeze([
  {
    adapter: "mcp_http",
    operation: "backfill",
    reason:
      "An MCP tool list is sent to the model on every session, so every tool costs context " +
      "permanently. Backfill is a one-shot bulk load that is disabled during normal operation; " +
      "paying a per-session cost for a surface open for minutes is the wrong trade. It carries " +
      "no guard rejection, so §22's bound on waivers is satisfied. Reach it over HTTP or the " +
      "command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "backfill",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_crew_name",
    reason:
      "Naming is assigned server-side as a side effect of register_session and claim " +
      "(ensureNameForSession, @/lib/agent-names) — an agent never needs to call this " +
      "separately, so it has no business sitting in a tool list with a required sessionId " +
      "field the other agent-facing tools' schemas do not explain. It carries no guard " +
      "rejection (handOutName's only failure mode is an exhausted pool, mapped to a plain " +
      "conflict), so §22's bound on waivers is satisfied. Reach it over HTTP or the command " +
      "line for the rare caller that wants a name with no other side effect.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_crew_name",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "readiness",
    reason:
      "Readiness answers a question infrastructure asks — a deployment gate, a compose " +
      "condition, a load balancer — and its consumers reach it as an unauthenticated HTTP " +
      "probe, which is the one shape an MCP tool cannot be. An agent has no use for it: a " +
      "session is already talking to a server that answered, so the question is settled by " +
      "the time any tool could ask it. It carries no guard rejection — it runs one query and " +
      "reports counts — so §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "readiness",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "hook_decision",
    reason:
      "Hook and scheduler infrastructure. Its callers are the hook client and the launcher, which " +
      "reach the service over its own HTTP routes, not through MCP; an agent session has no use for " +
      "it and cannot act on what it returns. It runs no state transition, so no registered guard " +
      "can reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command " +
      "line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "hook_decision",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "kill_guard",
    reason:
      "Hook and scheduler infrastructure. Its callers are the hook client and the launcher, which " +
      "reach the service over its own HTTP routes, not through MCP; an agent session has no use for " +
      "it and cannot act on what it returns. It runs no state transition, so no registered guard " +
      "can reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command " +
      "line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "kill_guard",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "record_tool_calls",
    reason:
      "Hook and scheduler infrastructure. Its callers are the hook client and the launcher, which " +
      "reach the service over its own HTTP routes, not through MCP; an agent session has no use for " +
      "it and cannot act on what it returns. It runs no state transition, so no registered guard " +
      "can reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command " +
      "line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "record_tool_calls",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_session_detail",
    reason:
      "Hook and scheduler infrastructure. Its callers are the hook client and the launcher, which " +
      "reach the service over its own HTTP routes, not through MCP; an agent session has no use for " +
      "it and cannot act on what it returns. It runs no state transition, so no registered guard " +
      "can reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command " +
      "line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_session_detail",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_fleet",
    reason:
      "Hook and scheduler infrastructure. Its callers are the hook client and the launcher, which " +
      "reach the service over its own HTTP routes, not through MCP; an agent session has no use for " +
      "it and cannot act on what it returns. It runs no state transition, so no registered guard " +
      "can reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command " +
      "line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_fleet",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "create_area",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "create_area",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "delete_area",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "delete_area",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_area",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_area",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "list_areas",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "list_areas",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "update_area",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "update_area",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "merge_areas",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "merge_areas",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "create_repo",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "create_repo",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "delete_repo",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "delete_repo",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_repo",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_repo",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "list_repos",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "list_repos",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "update_repo",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "update_repo",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_account",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_account",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "list_accounts",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "list_accounts",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "update_account",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "update_account",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_machine",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_machine",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "list_machines",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "list_machines",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "update_machine",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "update_machine",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "delete_person",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "delete_person",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "list_people",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "list_people",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "update_person",
    reason:
      "Reference-entity administration - a person curates the areas, repos, accounts, machines and " +
      "people a board refers to, through the web interface or the command line, and an agent " +
      "consumes the result by name rather than maintaining the table. Twenty of these spend context " +
      "on every session to serve an administrative task no agent performs. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "update_person",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_setting",
    reason:
      "Settings administration. A setting is a deployment-wide policy decision a person makes — " +
      "what the guards require, what the caps are — and an agent that could rewrite one could turn " +
      "off the checks it is subject to. It runs no state transition, so no registered guard can " +
      "reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_setting",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_settings",
    reason:
      "Settings administration. A setting is a deployment-wide policy decision a person makes — " +
      "what the guards require, what the caps are — and an agent that could rewrite one could turn " +
      "off the checks it is subject to. It runs no state transition, so no registered guard can " +
      "reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_settings",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "put_setting",
    reason:
      "Settings administration. A setting is a deployment-wide policy decision a person makes — " +
      "what the guards require, what the caps are — and an agent that could rewrite one could turn " +
      "off the checks it is subject to. It runs no state transition, so no registered guard can " +
      "reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "put_setting",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "patch_settings",
    reason:
      "Settings administration. A setting is a deployment-wide policy decision a person makes — " +
      "what the guards require, what the caps are — and an agent that could rewrite one could turn " +
      "off the checks it is subject to. It runs no state transition, so no registered guard can " +
      "reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "patch_settings",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "delete_setting",
    reason:
      "Settings administration. A setting is a deployment-wide policy decision a person makes — " +
      "what the guards require, what the caps are — and an agent that could rewrite one could turn " +
      "off the checks it is subject to. It runs no state transition, so no registered guard can " +
      "reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "delete_setting",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "remove_unrecognised_setting",
    reason:
      "Settings administration. A setting is a deployment-wide policy decision a person makes — " +
      "what the guards require, what the caps are — and an agent that could rewrite one could turn " +
      "off the checks it is subject to. It runs no state transition, so no registered guard can " +
      "reject it and §22's bound on waivers is satisfied. Reach it over HTTP or the command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "remove_unrecognised_setting",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "retype_to_task",
    reason:
      "Structural repair — rare, person-driven surgery on a board that has gone wrong, performed " +
      "deliberately by someone who has looked at it rather than reached for mid-task by an agent. " +
      "It runs no state transition, so it reaches no registered guard and §22's bound on waivers " +
      "is satisfied. Reach it over HTTP or as `standup item retype`.",
  },
  {
    adapter: "mcp_stdio",
    operation: "retype_to_task",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "restore_item",
    reason:
      "Structural repair — rare, person-driven surgery on a board that has gone wrong, performed " +
      "deliberately by someone who has looked at it rather than reached for mid-task by an agent. " +
      "It runs no state transition, so it reaches no registered guard and §22's bound on waivers " +
      "is satisfied. Reach it over HTTP or as `standup item restore`.",
  },
  {
    adapter: "mcp_stdio",
    operation: "restore_item",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "delete_item",
    reason:
      "Structural repair — rare, person-driven surgery on a board that has gone wrong, performed " +
      "deliberately by someone who has looked at it rather than reached for mid-task by an agent. " +
      "It runs no state transition, so it reaches no registered guard and §22's bound on waivers " +
      "is satisfied. It DOES refuse four ways, but on operation-level preconditions that carry ids " +
      "for callers to match on rather than on registered guards — those are unaffected by this " +
      "waiver and apply on every surface. Reach it over HTTP or as `standup item archive`.",
  },
  {
    adapter: "mcp_stdio",
    operation: "delete_item",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "record_intervention",
    reason:
      "Scoring and telemetry with no agent consumer — these feed dashboards and the intervention " +
      "scoring loop, both read by people. An agent neither records nor reads them in the course of " +
      "doing work. It runs no state transition, so no registered guard can reject it and §22's " +
      "bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "record_intervention",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_costs",
    reason:
      "Scoring and telemetry with no agent consumer — these feed dashboards and the intervention " +
      "scoring loop, both read by people. An agent neither records nor reads them in the course of " +
      "doing work. It runs no state transition, so no registered guard can reject it and §22's " +
      "bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_costs",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_activity",
    reason:
      "Scoring and telemetry with no agent consumer — these feed dashboards and the intervention " +
      "scoring loop, both read by people. An agent neither records nor reads them in the course of " +
      "doing work. It runs no state transition, so no registered guard can reject it and §22's " +
      "bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_activity",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "get_needs_you",
    reason:
      "A user-interface read (§22 names 'the board is a user-interface read' as the archetypal " +
      "waiver). This one backs a specific screen — the needs-you inbox, the Activity tab's paging, " +
      "the unread marker — and its shape is chosen for that screen rather than for a session. An " +
      "agent asks about its own work with get_item, my_work and progress_report. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_needs_you",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "mark_event_seen",
    reason:
      "A user-interface read (§22 names 'the board is a user-interface read' as the archetypal " +
      "waiver). This one backs a specific screen — the needs-you inbox, the Activity tab's paging, " +
      "the unread marker — and its shape is chosen for that screen rather than for a session. An " +
      "agent asks about its own work with get_item, my_work and progress_report. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "mark_event_seen",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "create_item",
    reason:
      "Deprecated in favour of the purpose-built creation tools, which state their required fields " +
      "in their own schemas rather than behind a conditional refinement. Keeping a superseded tool " +
      "in a list sent on every session spends context to offer agents the worse of two ways to do " +
      "the same thing. It remains on HTTP and the command line for callers already written against " +
      "it.",
  },
  {
    adapter: "mcp_stdio",
    operation: "create_item",
    reason: "Same as mcp_http — one MCP surface, two transports, same reasoning.",
  },
  {
    adapter: "mcp_http",
    operation: "loop_add",
    reason:
      "Folded into the single `loop` tool, which takes the verb as an `action` field. Six verbs " +
      "describing one capability spend the per-session tool-list budget six times over to say " +
      "`itemId` and `loopId` again; a caller reaching for any of them has already decided it is " +
      "working on loops. The folded tool dispatches to this operation, so its refusals, its guard " +
      "ids and its fields reach the caller unchanged, and it stays exposed on HTTP and the command " +
      "line. It runs no state transition, so no registered guard can reject it and §22's bound on " +
      "waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "loop_add",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "loop_get",
    reason:
      "Folded into the single `loop` tool, which takes the verb as an `action` field. Six verbs " +
      "describing one capability spend the per-session tool-list budget six times over to say " +
      "`itemId` and `loopId` again; a caller reaching for any of them has already decided it is " +
      "working on loops. The folded tool dispatches to this operation, so its refusals, its guard " +
      "ids and its fields reach the caller unchanged, and it stays exposed on HTTP and the command " +
      "line. It runs no state transition, so no registered guard can reject it and §22's bound on " +
      "waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "loop_get",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "loop_list",
    reason:
      "Folded into the single `loop` tool, which takes the verb as an `action` field. Six verbs " +
      "describing one capability spend the per-session tool-list budget six times over to say " +
      "`itemId` and `loopId` again; a caller reaching for any of them has already decided it is " +
      "working on loops. The folded tool dispatches to this operation, so its refusals, its guard " +
      "ids and its fields reach the caller unchanged, and it stays exposed on HTTP and the command " +
      "line. It runs no state transition, so no registered guard can reject it and §22's bound on " +
      "waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "loop_list",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "loop_edit",
    reason:
      "Folded into the single `loop` tool, which takes the verb as an `action` field. Six verbs " +
      "describing one capability spend the per-session tool-list budget six times over to say " +
      "`itemId` and `loopId` again; a caller reaching for any of them has already decided it is " +
      "working on loops. The folded tool dispatches to this operation, so its refusals, its guard " +
      "ids and its fields reach the caller unchanged, and it stays exposed on HTTP and the command " +
      "line. It runs no state transition, so no registered guard can reject it and §22's bound on " +
      "waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "loop_edit",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "loop_close",
    reason:
      "Folded into the single `loop` tool, which takes the verb as an `action` field. Six verbs " +
      "describing one capability spend the per-session tool-list budget six times over to say " +
      "`itemId` and `loopId` again; a caller reaching for any of them has already decided it is " +
      "working on loops. The folded tool dispatches to this operation, so its refusals, its guard " +
      "ids and its fields reach the caller unchanged, and it stays exposed on HTTP and the command " +
      "line. It runs no state transition, so no registered guard can reject it and §22's bound on " +
      "waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "loop_close",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "loop_delete",
    reason:
      "Folded into the single `loop` tool, which takes the verb as an `action` field. Six verbs " +
      "describing one capability spend the per-session tool-list budget six times over to say " +
      "`itemId` and `loopId` again; a caller reaching for any of them has already decided it is " +
      "working on loops. The folded tool dispatches to this operation, so its refusals, its guard " +
      "ids and its fields reach the caller unchanged, and it stays exposed on HTTP and the command " +
      "line. It runs no state transition, so no registered guard can reject it and §22's bound on " +
      "waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "loop_delete",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "create_project",
    reason:
      "Folded into the single `create_work` tool, which takes the kind as a required `type` field. " +
      "The three share seventeen fields of one common shape and differ by a single parent pointer, " +
      "so three near-identical schemas spend the per-session tool-list budget three times to " +
      "describe one decision. This is not `create_item`'s inference returning: `type` is stated by " +
      "the caller and never derived, and a type the supplied parent cannot produce is refused by " +
      "name. The folded tool dispatches to this operation, so every depth check and every refusal " +
      "here reaches the caller unchanged, and it stays exposed on HTTP and the command line. It " +
      "runs no state transition, so no registered guard can reject it and §22's bound on waivers " +
      "is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "create_project",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "create_task",
    reason:
      "Folded into the single `create_work` tool, which takes the kind as a required `type` field. " +
      "The three share seventeen fields of one common shape and differ by a single parent pointer, " +
      "so three near-identical schemas spend the per-session tool-list budget three times to " +
      "describe one decision. This is not `create_item`'s inference returning: `type` is stated by " +
      "the caller and never derived, and a type the supplied parent cannot produce is refused by " +
      "name. The folded tool dispatches to this operation, so every depth check and every refusal " +
      "here reaches the caller unchanged, and it stays exposed on HTTP and the command line. It " +
      "runs no state transition, so no registered guard can reject it and §22's bound on waivers " +
      "is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "create_task",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "create_subtask",
    reason:
      "Folded into the single `create_work` tool, which takes the kind as a required `type` field. " +
      "The three share seventeen fields of one common shape and differ by a single parent pointer, " +
      "so three near-identical schemas spend the per-session tool-list budget three times to " +
      "describe one decision. This is not `create_item`'s inference returning: `type` is stated by " +
      "the caller and never derived, and a type the supplied parent cannot produce is refused by " +
      "name. The folded tool dispatches to this operation, so every depth check and every refusal " +
      "here reaches the caller unchanged, and it stays exposed on HTTP and the command line. It " +
      "runs no state transition, so no registered guard can reject it and §22's bound on waivers " +
      "is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "create_subtask",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "progress_report",
    reason:
      "A fixed rendering of rows `my_work` already returns for the same input, and a rendering " +
      "is the one thing a caller can reproduce for itself from data it holds. Every tool costs " +
      "the per-session tool-list budget whether or not it is called, and this one buys a report " +
      "shape rather than a capability: no state is reachable through it that is not reachable " +
      "through `my_work`. It runs no state transition, so no registered guard can reject it and " +
      "§22's bound on waivers is satisfied. Reach it over HTTP or the command line, which is " +
      "where a scheduled report is generated from anyway.",
  },
  {
    adapter: "mcp_stdio",
    operation: "progress_report",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "poll",
    reason:
      "Its caller is a long-poll loop, not a reasoning agent: it blocks until work appears or a " +
      "timeout elapses, which is a shape a session cannot use — an agent holding a turn open " +
      "waiting for a change is an agent doing nothing with a context window. The same class as " +
      "the hook and scheduler operations already waived here, and for the same reason: the " +
      "consumer is a process that reaches the service over its own HTTP route. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied. " +
      "Reach it over HTTP.",
  },
  {
    adapter: "mcp_stdio",
    operation: "poll",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "report_usage",
    reason:
      "Its caller is an app that reads its own plan usage and reports it on a timer, not a " +
      "reasoning agent: a session has no figure to report, and every tool costs the per-session " +
      "tool-list budget whether or not it is called. It runs no state transition, so no " +
      "registered guard can reject it and §22's bound on waivers is satisfied. Reach it over " +
      "HTTP or the command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "report_usage",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "service_info",
    reason:
      "Most of what it returns is a catalogue of every operation, which every MCP client is " +
      "already sent on connect — so on this surface, and only on this surface, the bulk of the " +
      "answer is a duplicate of something the caller already holds. What it carried that nothing " +
      "else did — the build, the limits and the settings revision — now lives on `describe_tool`, " +
      "which is authenticated and is the one remaining MCP read whose subject is the contract " +
      "rather than the data; call it with no `tool` to get them. That home landed before this " +
      "waiver, deliberately, so the information was never unreachable in between. It runs no " +
      "state transition, so no registered guard can reject it and §22's bound on waivers is " +
      "satisfied. Reach the catalogue itself over the command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "service_info",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is identical on both.",
  },
  // The one waiver here whose reason is not about context cost. Every other
  // entry above withholds something an MCP client *could* usefully call but
  // should not pay for on every session; this one withholds something the
  // transport cannot actually serve.
  {
    adapter: "mcp_http",
    operation: "wait_for_crew",
    reason:
      "SCHEMA.md §18 states this directly: it is `standup crew wait`, 'because only a shell call " +
      "can be backgrounded — and backgrounding is the whole point'. A wait is useful precisely " +
      "while the caller does something else, and an MCP tool call blocks the session that made " +
      "it, so a waiting agent would sit idle for exactly the interval the wait was supposed to " +
      "free up. The transport cannot soften that either: this mount is stateless, so there is no " +
      "server-initiated message and no progress notification to report on a call still running " +
      "(`@/lib/mcp/http.ts` names this wait as the one thing that would need them). It is a read " +
      "that runs no state transition, so no registered guard can reject it and §22's bound on " +
      "waivers is satisfied. Reach it from a shell with `standup crew wait`, or over HTTP at " +
      "`GET /api/crew/wait` for a client that can hold a request open itself.",
  },
  {
    adapter: "mcp_stdio",
    operation: "wait_for_crew",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and a tool call blocks the calling " +
      "session on both. Backgrounding is the whole point, so the command line is the door.",
  },

  {
    adapter: "mcp_http",
    operation: "score_run",
    reason:
      "Folded into the single `score` tool, which takes the verb as an `action` field. Seven " +
      "scoring verbs spend the per-session tool-list budget seven times to describe one capability " +
      "— judging how a piece of work went — and a caller reaching for any of them has already " +
      "decided it is scoring something. The folded tool dispatches to this operation, so its " +
      "refusals, its guard ids and its fields reach the caller unchanged, and it stays exposed on " +
      "HTTP at `POST /api/runs/{id}/score` and on the command line as `standup score run`. It runs " +
      "no state transition, so no registered guard can reject it and §22's bound on waivers is " +
      "satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "score_run",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is " +
      "identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "derive_run_score",
    reason:
      "Folded into the single `score` tool as `action: derive`. Seven scoring verbs spend the " +
      "per-session tool-list budget seven times to say `runId` again; the verb is one enum field " +
      "rather than seven tool descriptions. The folded tool dispatches to this operation, so the " +
      "`scoring.auto_derive` rule and the `force` override stay in one place and reach the caller " +
      "unchanged. Still on HTTP at `POST /api/runs/{id}/derive` and as `standup score derive`. It " +
      "runs no state transition, so no registered guard can reject it.",
  },
  {
    adapter: "mcp_stdio",
    operation: "derive_run_score",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is " +
      "identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "accept_run_score",
    reason:
      "Folded into the single `score` tool as `action: accept`. The folded tool dispatches to " +
      "this operation, so the rule that omitting the facet list accepts every facet carrying an " +
      "agent score and no user score stays here rather than being restated. Still reachable on HTTP " +
      "at `POST /api/runs/{id}/accept` and as `standup score accept`. It runs no state transition, " +
      "so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "accept_run_score",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is " +
      "identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_run_scores",
    reason:
      "Folded into the single `score` tool as `action: runs`. An aggregate read of the same rows " +
      "the other scoring verbs write; splitting the read from the write across two tools would " +
      "spend the tool budget twice to describe one capability. Still on HTTP at " +
      "`GET /api/runs/scores` and as `standup score scores`. It is a read that runs no state " +
      "transition, " +
      "so no registered guard can reject it and §22's bound is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_run_scores",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is " +
      "identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "score_intervention",
    reason:
      "Folded into the single `score` tool as `action: intervention`. It rates a catalogue firing " +
      "rather than a run, but the question is the same shape — a 1-5 judgement from an agent or a " +
      "person — so a second tool would spend the budget twice to express one idea. The folded tool " +
      "dispatches here, so the rater rules reach the caller unchanged. Still on HTTP at " +
      "`POST /api/interventions/{id}/score` and as `standup score intervention`. It runs no " +
      "state " +
      "transition, so no registered guard can reject it.",
  },
  {
    adapter: "mcp_stdio",
    operation: "score_intervention",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is " +
      "identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_intervention_scores",
    reason:
      "Folded into the single `score` tool as `action: interventions`. The aggregate beside the " +
      "firing-level write, flagging the entries that persistently score 1 or 2. Still on HTTP at " +
      "`GET /api/interventions/scores` and as `standup score interventions`. It is a read that runs " +
      "no state transition, so no registered guard can reject it and §22's bound on waivers is " +
      "satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_intervention_scores",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost is " +
      "identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_projects",
    reason:
      "Folded into the single `project` tool as action list. Three verbs about one subject " +
      "spend the per-session tool-list budget three times, and a caller reaching for any of " +
      "them has already decided it is working on a project. The folded tool dispatches to this " +
      "operation, so its refusals, its guard ids and its fields reach the caller unchanged, and " +
      "it stays exposed on HTTP and on the command line. It is a read that runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is " +
      "satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_projects",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_project_detail",
    reason:
      "Folded into the single `project` tool as action detail. The full read beside the list " +
      "read and the repair; splitting one subject across three tools spends the budget three " +
      "times to say `id` again. The folded tool dispatches to this operation, so the child and " +
      "activity limits stay its own rather than being restated. Still reachable on HTTP and the " +
      "command line. It is a read that runs no state transition, so no registered guard can " +
      "reject it.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_project_detail",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "repair_stuck_projects",
    reason:
      "Folded into the single `project` tool as action repair. The folded tool forwards `apply` " +
      "exactly as it arrived, so this operation's own dry-run default still decides what an " +
      "unmentioned flag means — a repair that was not asked to write reports what it would " +
      "change and writes nothing. Still reachable on HTTP and as `standup project repair`. It " +
      "reconciles rollup state rather than running a registered state transition, so no " +
      "registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "repair_stuck_projects",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "register_session",
    reason:
      "Folded into the single `session` tool as action register. Registering a session and " +
      "reading a session's shape are the same subject seen twice, so two tools spend the " +
      "per-session tool-list budget twice to describe one. The folded tool dispatches to this " +
      "operation, so the `mayClaim` answer stays resolved against the " +
      "hook.require_registration_to_claim setting here rather than being recomputed. Still " +
      "reachable on HTTP and as `standup session register`. It runs no state transition, so no " +
      "registered guard can reject it.",
  },
  {
    adapter: "mcp_stdio",
    operation: "register_session",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_session_shape",
    reason:
      "Folded into the single `session` tool as action shape. The read beside the registration, " +
      "and the one a session-shaped guard consults. The folded tool dispatches to this " +
      "operation, so its window bound stays its own. Still reachable on HTTP and as `standup " +
      "session shape`. It is a read that runs no state transition, so no registered guard can " +
      "reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_session_shape",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_item_detail",
    reason:
      'Folded into `get_item` as `full: "detail"`, one of three depths that read a name rather ' +
      'than infer one. `get_item` already took a `full` flag meaning "the whole row"; the detail ' +
      "wrapper is that same row plus its subtasks, artifacts, history, summary, build status and " +
      "assignments, and its `item` key is the identical `ItemRecord` from the identical builder — " +
      "so one read at a stated depth describes the axis the flag already meant, rather than two " +
      "tools spending the per-session tool-list budget twice. `full: true` is UNCHANGED and still " +
      "returns the bare row, deliberately: the response-size guard names `get_item` as the " +
      "narrower call when this read is refused for size, and widening the flag would make that " +
      "escape hatch inherit the failure it escapes. The folded tool dispatches to this operation " +
      "in the same context, so its size refusal and its two limits reach the caller unchanged, " +
      "and it stays exposed on HTTP, where the item detail view reads it. It runs no state " +
      "transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_item_detail",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_item_body",
    reason:
      'Folded into the single `read_item` tool as action body. The three bounded reads of one item are one capability seen three times — what a caller reaches for when the whole-item read will not fit, each returning a different unbounded axis of the same item in windows — so three tools spend the per-session tool-list budget three times to describe one decision. The folded tool dispatches to this operation, so its character-offset paging and its own size refusal reach the caller unchanged. **Its reachability is the point of the waiver, not a casualty of it**: the response-size guard names this read as the remedy when a body will not fit, and the advice is re-spelled to `read_item` with `action: "body"` in the same change, because `advice.ts` fails the build on advice naming a tool the caller cannot call. Still on HTTP and the command line. It runs no state transition, so no registered guard can reject it and §22\'s bound on waivers is satisfied.',
  },
  {
    adapter: "mcp_stdio",
    operation: "get_item_body",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_item_history",
    reason:
      "Folded into the single `read_item` tool as action history. Same grouping as action body — one item read in windows, a different unbounded axis. **This one was un-waived once before and for a reason that still holds**: it is the only call returning the note and checkpoint TEXT of an arbitrary item, so when the response-size guard refuses the whole-item read, an agent with no route here is stranded — two sessions were, one tried six routes. What that episode established is that the REMEDY must stay reachable, not that this NAME must stay unwaived; folded into an exposed tool it is still reachable, and the guard's advice moves to `read_item` with `action: \"history\"` and `full: true` in the same change. Still on HTTP and the command line. It runs no state transition, so §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_item_history",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "get_item_artifacts",
    reason:
      "Folded into the single `read_item` tool as action artifacts. Same grouping as the other two, and the other half of the stranding case `get_item_history` records: on a long-lived item the artifacts are frequently the whole reason the response did not fit, and this is what reaches them — by `kind`, by `artifactId`, and by page. Reachable through the fold, with the guard's advice re-spelled to `read_item` with `action: \"artifacts\"` in the same change. Still on HTTP and the command line. It runs no state transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "get_item_artifacts",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "claim",
    reason:
      "Folded into the single `ownership` tool as action claim. The three ownership verbs are one lifecycle — taking an item, giving it up, displacing its holder — and they spend their own documentation pointing at each other: this operation's `claims.one_crew_per_item` refusal ends \"Take it over through supersession rather than claiming alongside it\", which is `takeover`, and `release`'s contract says the same in reverse. **On §22's bound**: this operation CAN be rejected by a registered guard, and a fold loses no guard coverage, which is what the bound protects — the delegate runs through its own schema and handler in the same context and throws the SAME refusal object, so the guard's `code`, `guard` id and `fields` reach an MCP caller unchanged. The machine check is narrower still and independently satisfied: the operations reaching `runGuards` through the state machine are `transition_item` and `complete_item`, and this is not among them. Still exposed on HTTP and the command line.",
  },
  {
    adapter: "mcp_stdio",
    operation: "claim",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "release",
    reason:
      "Folded into the single `ownership` tool as action release. Same lifecycle as action claim: a session gives up its OWN live row here, and ending somebody else's claim is action takeover — a distinction this operation's own contract already had to spell out when the two were separate tools, and which reads better as two actions of one tool than as two tool names. The folded tool dispatches to this operation, so its refusals are unchanged. Still on HTTP and the command line. It runs no state transition, so §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "release",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "takeover",
    reason:
      'Folded into the single `ownership` tool as action takeover. **This operation was un-waived once before and for a reason that still holds**: `claims.one_crew_per_item` refuses a claim on a held item and ends "Take it over through supersession rather than claiming alongside it", and this is the only operation that performs that — two sessions hunted for a tool named "supersession" and both settled on calling `release` on the dead holder, a guessed answer on the operation that decides ownership. What that established is that the REMEDY must stay reachable, not that this NAME must stay unwaived: folded into an exposed tool it is reachable, and it is now reachable from the very tool whose refusal prescribes it, which is a shorter path than before. Still on HTTP and the command line. It runs no state transition, so §22\'s bound on waivers is satisfied.',
  },
  {
    adapter: "mcp_stdio",
    operation: "takeover",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "checkpoint",
    reason:
      "Folded into the single `record` tool as action checkpoint. The four ways an agent puts something on an item's record are one act seen four times — a resume point, a remark, a produced artifact, a capability gap — and a caller reaching for any of them has already decided it is writing to the record rather than reading it or moving the work. **The one thing a fold could bury here is stated instead of buried**: this action needs a LIVE ASSIGNMENT and refuses with `conflict` without one, while action note needs none, and that asymmetry is written into the folded tool's contract rules where `describe_tool` returns it. The folded tool dispatches to this operation, so the assignment check and its refusal reach the caller unchanged. Still exposed on HTTP and the command line. It runs no state transition, so no registered guard can reject it and §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "checkpoint",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "note",
    reason:
      "Folded into the single `record` tool as action note. The counterpart to action checkpoint and the one an agent usually wants: it needs no assignment at all, which makes it the right call for a dispatched agent that was never assigned or for anyone recording alongside the holder. That distinction is the most-got-wrong thing about these two operations, so it is stated in the folded tool's contract rules rather than left to be discovered through a refusal. The folded tool dispatches to this operation. Still on HTTP and the command line, and it runs no state transition, so §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "note",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "record_artifact",
    reason:
      "Folded into the single `record` tool as action artifact. Recording a produced thing — a plan, a review, a commit, a check run — is the same act as the other three actions: writing to an item's record. Its kind enum is carried as `artifactKind` rather than `kind`, because `loop` uses `kind` for an unrelated enum and one word meaning two things on adjacent tools is a guess rather than a name. Every rule this operation declares — the commit sha a commit artifact must carry, the status a check_run's body must be, who may record a merge_approval — is enforced by this operation and reaches the caller through the fold unchanged. Still on HTTP and the command line. It runs no state transition, so §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "record_artifact",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "report_blocked_on_tool",
    reason:
      "Folded into the single `record` tool as action blocked_on_tool. Reporting a tool that could not be used for work an item asked for is a record of what happened, which is what the other three actions are — and it is the action an agent reaches for at exactly the moment it is having trouble finding the right tool, so putting it behind the name it is already using is the point rather than a side effect. The folded tool dispatches to this operation. It has BOTH an HTTP route and a command-line verb, so it is reachable on two surfaces besides the fold, and it runs no state transition, so §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "report_blocked_on_tool",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "doc_get",
    reason:
      "Folded into the single `doc` tool as action get. Reading some entries of a document, reading one document across an item's children, and writing some keys are one capability seen three ways, and they point at each other: get returns the `rev` that patch takes as `ifRev`, and a patch conflict tells the caller to read again. Three tools would spend an MCP tool list's per-session context three times to describe one decision. Still exposed on HTTP and the command line. It runs no state transition, so §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "doc_get",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "doc_list",
    reason:
      "Folded into the single `doc` tool as action list. Same capability as action get: the same document, read across an item's children rather than on one item, with its own parent field (`parentId`) so the tool never has to make one field mean two things. Still exposed on HTTP and the command line. It runs no state transition, so §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "doc_list",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
  {
    adapter: "mcp_http",
    operation: "doc_patch",
    reason:
      "Folded into the single `doc` tool as action patch. The write half of the same capability. This operation can be refused (a conflict on `ifRev`) but runs no registered guard, so a fold loses no guard coverage: the delegate runs through its own schema and handler in the same context and throws the same refusal object. Still exposed on HTTP and the command line. It runs no state transition, so §22's bound on waivers is satisfied.",
  },
  {
    adapter: "mcp_stdio",
    operation: "doc_patch",
    reason:
      "Same as mcp_http — one MCP surface, two transports, and the per-session tool-list cost " +
      "is identical on both.",
  },
]);

/** Whether `adapter` deliberately does not expose `operation`. */
export function isWaived(adapter: AdapterName, operation: string): boolean {
  return ADAPTER_WAIVERS.some(
    (waiver) => waiver.adapter === adapter && waiver.operation === operation,
  );
}

/**
 * The waiver by which `adapter` withheld `operation`, if it did.
 *
 * Distinct from `isWaived` because a caller that named a withheld operation
 * is owed the *reason*, not just a boolean: the reason is where the
 * alternative route is stated ("reach it over HTTP or the command line"),
 * and an adapter answering such a call has nothing else to offer.
 */
export function waiverFor(adapter: AdapterName, operation: string): AdapterWaiver | undefined {
  return ADAPTER_WAIVERS.find(
    (waiver) => waiver.adapter === adapter && waiver.operation === operation,
  );
}

/** Every waiver for one adapter. */
export function waiversFor(adapter: AdapterName): readonly AdapterWaiver[] {
  return ADAPTER_WAIVERS.filter((waiver) => waiver.adapter === adapter);
}

/**
 * The operations `adapter` should expose, given a full list.
 *
 * Adapters that derive their surface from the operation registry call this
 * instead of the registry directly, so a waiver takes effect by being
 * declared rather than by each adapter remembering to honour it.
 */
export function exposedOperations<T extends { readonly name: string }>(
  adapter: AdapterName,
  operations: readonly T[],
): T[] {
  return operations.filter((operation) => !isWaived(adapter, operation.name));
}

/** Guards against a waiver naming an adapter that does not exist — checked by a test, not by hope. */
export function waiversNameRegisteredAdapters(): boolean {
  return ADAPTER_WAIVERS.every((waiver) => ADAPTER_NAMES.includes(waiver.adapter));
}

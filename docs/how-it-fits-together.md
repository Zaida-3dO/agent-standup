# How the gates, the hook and the interventions fit together

The reasoning behind the rules in `CLAUDE.md`.

## What a session can do end to end

An item minted through the product walks the full state machine on service calls alone —
`plan_review → executing → in_review → merged` — because the artifacts each transition guard reads
are writable through the service.

**Take the transition, then record the commit — not the other way round.** `artifact.evidence_at_tip`
asks whether the plan approval is current against the item's tip, and the tip is the newest `commit`
artifact. A plan reviewed before any commit existed records no sha, which matches a null tip and is
correctly current; recording a commit first makes the tip non-null and that same approval stops
matching. Nothing has changed about the plan — only the order of two writes — but the transition is
refused. Three builders in one wave hit this and each spent a `review_evidence_override`, which is
counted permanently. `appliesTo` is `(plan_review, executing)` only, so a commit recorded _after_ the
transition is never examined by this guard.

Two decisions in `record_artifact` are load-bearing and worth knowing before changing it.
`reviewRound` defaults to the item's current round, which is what lets the merge gate — it takes
`max(reviewRound)` across every kind — read a commit at the round its own review is on.
`createdByType` is resolved from an explicit creator or a live assignment and is **never guessed**,
because it is what makes a `merge_approval` a person's recorded decision rather than an agent's. Completing
as merged waits on no recorded approval or review: a missing `code_review` or `merge_approval` produces
no nudge, whatever the item's `merge_authority`.

`request_review` is a separate operation from recording a review, not an oversight: the two are
opposite ends of the same exchange, made by different parties at different times, and the event
points at no artifact row precisely because there is nothing yet to point at.

MCP tools are derived from the operation registry (`src/lib/mcp/tools.ts` over
`src/lib/service/registry.ts`), so registering an operation is the whole of that adapter's work.
Resist adding a second list of tools — there is nowhere to forget an operation.

### The hook

A single script (`src/bin/standup-hook.ts`) serves `PreToolUse`, `PostToolUse` and `Stop`. **It pings
the server and does what it is told.** It holds no rules, no matcher and no cache: it reports the
event, renders the answer, and that is the whole of it. Every rule worth having is conditional on
item state, claim state, review artifacts or budget, none of which a script can see.

Keeping it this thin is what protects the **protocol version**. A hook is installed on a machine and
then forgotten, so anything put in the script is a reason to one day need every installation to
update. Adding a rule there — even a small, safe one — spends that property.

The phases are not symmetrical. `PreToolUse` holds the call until the server answers and denies on a
`block`. `PostToolUse` and `Stop` report and may carry a nudge, but **can never block**: the call has
already run. That invariant is enforced independently in the script and in the service operation, so
breaking it takes both being wrong at once.

**It fails OPEN** — an unreachable server, an unreadable payload and an unrecognised decision all
allow. `DECISIONS.md` §16 carries the reasoning and the note that row #128 must revisit it for `pre`
once real blocking exists.

The hook is built but deliberately absent from `package.json`'s `bin`: it is a path a tool is
configured to execute, not a command a person runs.

### Interventions

`src/lib/interventions/` is the shape gating returns in (`docs/plans/INTERVENTIONS.md`, row #128): a
registry keyed by id, each entry declaring a phase, an audience, a default level, timing and two
messages. A **predicate returns a verdict as a value** — `{triggered, level?, message?, data?}` — and
the registry decides what to do with it; a predicate that emitted its own nudge could never be
swapped for an external script. Predicates read only the context handed to them and reach no
database, which is the contract that makes user-supplied entries possible later.

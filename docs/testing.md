# Testing: what the tools do, and the traps

The rules are in `CLAUDE.md`.

## Testing is a core tenet

**Every feature ships with extensive tests.** Not a smoke test — tests that would actually fail if
the behaviour regressed. A PR that adds behaviour and no tests is incomplete, and saying "it's
covered by the integration tests" is not an answer when those don't exist yet.

- **Setup work is the exception, and only setup work.** Scaffolding, config, CI wiring and deployment
  plumbing don't need unit tests; they're proved by the pipeline running. Everything after that does.
- **Prefer many small PRs, each fully tested, over one large PR tested at the end.** A single
  transition guard is a perfectly good PR: the guard, and the unit tests that prove it both allows
  what it should and **rejects what it shouldn't**. The rejections are the point — a guard that never
  refuses anything passes a happy-path test suite and protects nothing.
- **Test the error paths and the boundaries**, not just the success case: the rejection message, the
  missing required field, the concurrent claim, the state that shouldn't be reachable.
- **Integration and end-to-end tests come once the surface exists** — once there's an API and a
  schema to run against, not before. Unit tests are not a placeholder for them; both are wanted.

If a change is genuinely untestable, say why in the PR rather than skipping quietly.

### Hand-mutation proves a test asserts something — run it TARGETED

CI mutation testing was removed in #371 in favour of hand-mutating your own diff, so this is now
a thing you do by hand and nothing reminds you how. Break the behaviour deliberately, run the
tests, and confirm they fail. A test that still passes against broken code is asserting nothing,
and that is the failure this catches — a `rules.length > 0`-style assertion once let a wrong
contract through precisely because it checked presence rather than substance.

**Run the affected test FILES, not the suite.** Measured on this repo: one targeted file is
**~38s**, the full suite is **~3m10s**. That 5x multiplies by every mutation — five mutations is
the difference between ~3 minutes and ~16.

```bash
npx vitest run tests/assignment-refusal.test.ts tests/claim-release-heartbeat-checkpoint-note.test.ts
```

**Batch files into one invocation.** Nearly all of that 38s is fixed startup — migrations,
transform, import — while the assertions themselves ran in **8ms**. The cost is per _invocation_,
so two files in one command cost barely more than one.

**Run the full suite once at the end**, not before each mutation. And if a known flake is already
documented (see the two below), cite it rather than re-running the suite to re-measure it.

**Size the effort to the change.** A contract surface, an auth path, or anything that has already
caused an incident earns thorough treatment. A small follow-up with green CI usually needs two or
three mutations on the genuinely load-bearing assertion. Over-verifying is a real cost, not a free
safety margin.

## Setting up a working tree

```bash
npm ci
npx prisma generate      # NOT optional, and `npm ci` does not do it
```

**Why the second line is called out.** There is no `postinstall` hook, so `npm ci` leaves
`@prisma/client` as the placeholder module it ships as. Every crew works in a fresh
`git worktree`, which gets its own empty `node_modules`, so an ungenerated client is the
normal state of new work rather than a broken machine — and without it several suites fail
in ways that read as defects in the code under test, not as a missing build step (the worst
of them reports `expected Error: @prisma/client did not initialize … to be an instance of
DatabaseUnreachableError`, which sends you into the boot code for no reason).

The test run refuses to start on an ungenerated client and says this in one line, so the
step is enforced rather than merely documented — see `scripts/lib/prisma-client-state.mjs`.

## Local checks before a push

`npm install` (or `npm ci`) wires a pre-push git hook (`.githooks/pre-push`, installed by the
`prepare` script — nothing to run by hand) that runs `format:check` and `lint` before a push
leaves the machine. Those are the two fastest checks CI runs, and the two that need nothing but
the source tree — no database, no container. The hook does **not** run the test suite: it needs a
live database and takes minutes, and a slow hook is one that gets bypassed and then protects
nothing. It works identically on Windows and Linux — git runs a
`core.hooksPath` script with `sh`, and Git for Windows ships one for that purpose, so there is
nothing to install or branch on per platform.

**Lint warnings do not block a push — lint errors do.** `eslint` exits non-zero on **errors** only;
no `--max-warnings` is passed by the hook or by CI. So a run ending
`✖ 13 problems (0 errors, 13 warnings)` is a **pass**, and the hook says so on its last line
(`pre-push: passed — pushing`). The rules this repo genuinely enforces are declared severity
`error` in `eslint.config.mjs` — the database-client import allowlist and the events-backfill
boundary — and those block exactly as intended.

This matters most on a **first** push. eslint prints the repo's outstanding warnings on every run,
including a successful one, so a newcomer sees findings in files they never touched and reasonably
reads them as a refusal. They are not being asked to fix those. Read the verdict line, not the
volume of output: if it says `passed`, the push went through. Warnings in files you did not modify
are never yours to clear as a condition of pushing.

**Bypass in an emergency:** `git push --no-verify`. CI still runs the full check list regardless,
so a bypass costs a slower feedback loop, not correctness.

### Run the suite with `npm test` — and never read `$?` through a pipe

```bash
npm test                        # the documented way; add vitest args after `--`
npm test -- tests/claims.test.ts
```

**`npm test` runs `scripts/run-tests.mjs`, not vitest directly.** The difference is not cosmetic.

Three crews on 2026-08-25 reported the suite "exiting 0 with 106 failed test files". The runner was
not lying — **the shell was**. A POSIX pipeline reports the status of its _last_ command, so the
near-universal idiom

```bash
npx vitest run 2>&1 | tail -40      # ← reports tail's 0, discards vitest's 1
```

throws vitest's exit code away. The output above it is completely truthful, which is what made this
so convincing and so hard to pin down: a human reading the transcript sees the failures, a script
checking `$?` sees success, and the runner gets blamed for the contradiction. Measured directly,
vitest 4 exits 1 on a failing test, on a failing suite, and on a bad reporter — every time.

`scripts/run-tests.mjs` gives you two independent guarantees:

1. It spawns vitest **without a shell**, so no pipeline can reassign the status.
2. It **parses vitest's own printed summary** and fails on it — so a run that reports failed files,
   or that ran **no test files at all**, fails even if the child returned 0. The verdict is the
   **last line on stdout** (`[run-tests] PASS —` / `[run-tests] FAIL —`), specifically so it
   survives `| tail`.

It never turns a failure into a success — there is no path through it that exits 0 when vitest
exited non-zero, and `tests/run-tests-runner.test.ts` asserts that exhaustively. `npm run test:raw`
is bare vitest, for when you want the unwrapped thing; it carries the pipe hazard above.

**If you must pipe, use `set -o pipefail`** — or just read the `[run-tests]` line.

### `--reporter=basic` does not exist any more

It was removed in vitest 3. Passing it produces a startup error and a run that executes **zero
tests** — which, read through a pipe, is a fast and utterly empty green. `npm test` rejects it up
front and names a replacement (`--reporter=dot` for the terse output it used to give), because
vitest's own error can only say it failed to resolve the string `basic`.

### A fresh worktree needs `npx prisma generate`

`npm ci` does **not** generate the Prisma client — there is no postinstall hook — and every worktree
gets its own empty `node_modules`. Without it, roughly a third of the suite fails on
`@prisma/client did not initialize yet`, and several of those failures read as defects in the code
under test rather than a missing build step.

`tests/helpers/global-setup.ts` stops the run up front with one actionable sentence instead. Note
that this bites after a **rebase onto a new migration** too, not only in a brand-new worktree: a
client generated against an older schema is stale in exactly the same way.

### A local run without a database checks far less — and now says so

Most test files self-gate on `TEST_DATABASE_URL` — `const describeIfDb = testDatabaseUrl ? describe
: describe.skip` — so with no database set, every assertion in them is **skipped**. A skip is not a
failure, so `npm test` goes green having checked none of them. That is a comfortable green with a
hole in it, and the hole has cost real time: a change once deleted a body of behaviour and left tests
still asserting the deleted version, and every local run skipped the file and reported nothing until
somebody stood up Postgres by hand.

**`npm test` now states which situation you are in**, at the start of the run and again at the end,
so the two cannot be confused:

```
DATABASE-GATED SUITES: SKIPPED — TEST_DATABASE_URL is not set.
135 of 498 test files gate on it and will SKIP ENTIRELY.
```

versus `DATABASE-GATED SUITES: ENABLED` when it is set. **Read that banner before you believe a
green run.** A full local run is ~498 files / ~10,600 tests; a run without a database is ~401 /
~8,270. If you changed anything with a database-backed test and the banner says SKIPPED, your change
was not exercised.

```bash
npm run check:db-gated     # lists exactly which files gate on a database
npm run db:up              # a local Postgres, then export TEST_DATABASE_URL to run them
```

**`DATABASE_URL` is not a substitute and is deliberately not accepted as one.** It is the variable
everything else here uses, which is why it is the common wrong guess — but these files do not read a
database, they `CREATE` one, clone templates into it and `DROP ... WITH (FORCE)`. Pointing them at
your application's database would destroy it. Set `TEST_DATABASE_URL` to a **disposable** server; if
you set only `DATABASE_URL`, the banner tells you so by name rather than skipping in silence.

CI runs both halves: `Static checks & build` has no database and _reports_ what it is skipping, while
`Database tests` runs `check:db-gated:require`, which **fails** if `TEST_DATABASE_URL` is missing —
otherwise a service container that quietly stopped starting would skip every gated suite and pass,
which looks identical to a healthy run.

**What that check does not tell you:** it reads source text and one environment variable, and never
runs a test. A green `--require-db` means a URL was offered, not that a database answered on it, and
it recognises the gate by the shape written above — a file inventing a different spelling is invisible
to it.

### Two known flakes under full-suite load — check before you assume a regression is yours

Both are load-dependent: they fail as part of the full `npm test` run and pass in isolation. Neither
is a property of any one PR's diff — reviewers have reproduced both against plain `main` content. Tell
them apart by file and failure shape before writing either off:

- **`tests/merge-guards.test.ts`** — a call-count mismatch, not a timeout. Tracked as row
  `1d56cd0e-e8e7-4439-833f-541bec8d7f03`.
- **`tests/cli-init-dispatch.test.ts`** — the `runCli — init dispatch order > reaches
runInitCommand even when nothing is configured at all` case times out at 30000ms under full-suite
  load; run alone (`npx vitest run tests/cli-init-dispatch.test.ts`) it passes reliably. The failure
  signature points at contention (a tight timeout, a shared resource, or a fixture assuming it runs
  alone), but nobody has diagnosed the cause yet, so treat that as a lead for whoever picks it up next,
  not a fix already in hand.

If a run on your branch turns up a failure in either file, the fast check is whether the same test
fails on `main` on its own — reproduce with `main`'s content for the files you touched (or a clean
checkout of `main`) before spending time on a fix that isn't yours to make.

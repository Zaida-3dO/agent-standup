# CLAUDE.md — Agent Standup

A task tracker for AI coding agents. Next.js (front end and API in one bundle) · Prisma · Postgres. The image is built
in CI, pushed to GHCR and **pulled** on the server: never built on the server, no bind mounts.

This file holds the rules. The reasons and the details are in `docs/`; open the one your work touches:

| Before you | Read |
|---|---|
| plan or build a piece of work | `docs/plans/`: `MILESTONES.md` (the work), `PLAN.md` (how it works), `SCHEMA.md` (tables, config, endpoints), `DECISIONS.md` (why) |
| change a gate, `record_artifact` or the hook | `docs/how-it-fits-together.md` |
| add a check script, waive `check:external-refs`, or see it fail | `docs/public-repo-checks.md` |
| believe a test run that surprises you, or stand up a database | `docs/testing.md` |
| resolve a conflict, see `main` go red, finish a milestone, or clean up worktrees | `docs/merging-and-worktrees.md` |
| cut a release or publish to npm | `docs/releasing.md` |

## This repository is PUBLIC

Anything pushed is world-readable at once and for good: deleting it later leaves it in the history. Read the whole staged
diff (`git diff --cached`) before **every** commit. Any of these is a stop:

- **Credentials:** tokens, passwords, keys, session cookies, connection strings with a password, `.docker/config.json`, a real `.env`
- **Personal data:** names, emails, phone numbers, addresses, OS usernames, account handles
- **Local paths:** anything absolute (`C:\Users\...`, `/home/...`), mapped drives, network shares
- **Private infrastructure:** internal hostnames, LAN addresses, private URLs, revealing port mappings
- **Private project names:** the owner's other repos, self-hosted services, automation tooling

An agent's working codename is not a secret: fine in commits and pull requests; in a tracked file write the role instead
("the review found").

**Write so nothing private gets in:**
- People by role ("the user", "a second user"), services by what they are ("the NAS"), invented examples (`user-a`, `web`, `desktop`).
- Machine-specific values are environment variables; `.env.example` carries the key with a placeholder.
- Never write a list of the real values to search for: that publishes them.
<!-- external-ref-ok-next-line: this rule has to quote the phrasing it forbids in order to state it -->
- Describe nothing by what it succeeds: no predecessor, no "replaces X". Give the principle behind a decision instead.
  `npm run check:external-refs` catches the common phrasings only, so a green run does not replace reading the diff.
  Reword a match rather than waive it.

**If something sensitive was committed:** a follow-up commit does not remove it. Rewrite the history and force-push, rotate
any credential at once, and tell the owner plainly.

## Set up a working tree

```bash
git fetch origin && git worktree add <path> -b <branch> origin/main   # never from the shared checkout as it stands
npm ci
npx prisma generate      # npm ci does not do it; without it a third of the suite fails in misleading ways
```

Run `npx prisma generate` again after **any** change to `schema.prisma` and after a rebase that brings in a migration. Until
then the client rejects a new enum value although the database has it.

## Tests

- Every feature ships with tests that fail if the behaviour regresses, above all the **rejections**: a guard that never
  refuses protects nothing. Cover error paths and boundaries. Only scaffolding, config and CI wiring need none. If a change
  cannot be tested, say why in the PR.
- **Break it on purpose.** Change the behaviour by hand, run the affected test files (several in one command), and see them
  fail. Two or three such breaks for a small change, more for a contract, an auth path or past trouble.
- A script used as a gate ships a test that it fails on a seeded violation, and says what a green result does not mean.
- Use `npm test` (`npm test -- tests/claims.test.ts` for one file), never bare vitest through a pipe: the pipe hides its exit
  code. The verdict is the last line, `[run-tests] PASS` or `FAIL`. There is no `--reporter=basic`; use `--reporter=dot`.
- **Read the database banner before you believe a green run.** `DATABASE-GATED SUITES: SKIPPED` means a quarter of the test
  files checked nothing. Run `npm run db:up` and set `TEST_DATABASE_URL` to a **disposable** server: the tests create and
  drop whole databases. Never point it at the application's `DATABASE_URL`.
- Run the full suite once, at the end. `tests/merge-guards.test.ts` (a call-count mismatch) and
  `tests/cli-init-dispatch.test.ts` (a 30 s timeout) are known to fail only under full load: check them alone, and on
  `main`, before you treat a failure there as yours.

The pre-push hook runs `format:check` and `lint`. Lint **warnings** never block, and warnings in files you did not touch are
not yours to fix: read the `pre-push: passed` line. `git push --no-verify` is for emergencies; CI still checks everything.

## Pull requests and merging

- `main` is protected: linear history, and every change arrives by pull request. One PR is one piece of work from
  `MILESTONES.md`, ready to start when everything in its "Needs" column is merged. Many small, fully tested PRs beat one
  large one.
- **Branch from `main`, never from another PR's branch:** such a PR runs no checks, and merging its parent with
  `--delete-branch` closes it for good. No checks showing? Look at `gh pr view <n> --json mergeable,mergeStateStatus` first:
  a PR with a conflict runs none either.
- Conventional commit prefixes (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `ci:`); say what changed and why.
- If the PR delivers a board row, put the row's **full UUID** in the title or body (`Row: <uuid>`).
- When you open a PR, start `gh pr checks <n> --watch` in the background with a timeout, and act on the result.
- **Merging is pre-authorised** once the change is reviewed and the required checks are green (`Build & test`,
  `Actionlint (required)`, `Docker build (required)`). Merge, then start the work it unblocked. Not covered: skipping the
  review (your own check of your own code is not one), and anything else that is outward-facing or hard to reverse. Fix a
  blocking finding and have it reviewed again; do not merge it as a follow-up.
- Two PRs for one problem: take the one that finishes the job, not the one that is green first.
- **Do not chase `main`.** Being behind does not block a merge. Rebase (never merge) only for a real conflict or a fix you
  need: keep everyone else's landed changes, regenerate the lockfile with `npm install`, and run the checks again. A rebase
  needs a fresh approval.
- `main` red after two good PRs met is normal: open a small fix PR.
- **Changed the hook (`src/bin/standup-hook.ts` or what it bundles)?** Copying it again into each workspace that uses it is
  part of the merge; merging deploys nothing.
- A worktree belongs to its agent until that agent has reported. Nobody removes their own:
  `node scripts/sweep-worktrees.mjs` (a dry run; `--apply` removes) clears what is provably on `main`.

## Working in this repo

- **Every adapter is a thin shell over a service call:** resolve the input, call one operation, shape the answer. Only `src/lib/service/`,
  `src/lib/settings/` and `prisma/` may import the database client (lint and `npm run check:db-imports` enforce it).
- **MCP tools come from the operation registry** (`src/lib/service/registry.ts`). Register the operation; never add a second
  list of tools.
- **Migrations only add.** Never edit one that has been applied.
- **The hook holds no rules.** It reports the event and does what the server answers. It fails **open**, and only
  `PreToolUse` may block. Rules belong on the server, in `src/lib/interventions/`, where a predicate returns a verdict and
  touches no database.
- **On the board, take the transition first, then record the commit.** Recorded first, the commit makes the plan's approval
  look out of date and `plan_review → executing` is refused.
- `createdByType` is never guessed: it is what makes a `merge_approval` a person's decision.
- `agent-standup` is published to npm by hand, because it needs a 2FA code. CI must never try.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

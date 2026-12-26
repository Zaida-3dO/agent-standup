# Merging, the final pass, and worktrees

The rules are in `CLAUDE.md`. This is why they are what they are, and the longer procedures.

## Standing authorisation — keep the queue moving

**Merging is pre-authorised. Do not stop to ask.** Once a change has been through review and its
checks are green, merge it, and then **immediately start the work that merge just unblocked** — look
up which PRs in `MILESTONES.md` have all their prerequisites met and dispatch them.

The point is that a merge is not the end of a piece of work; it is the event that releases the next
one. Waiting to be told to continue wastes the whole reason the dependency graph exists.

Two things this authorisation does **not** cover, because they aren't merges:

- Anything **outward-facing or hard to reverse** beyond the merge itself — deleting or renaming the
  repository, rewriting published history, changing who can access it.
- **Skipping the review.** Review is the gate this authorisation is conditional on. A green merge
  button is not a review, and neither is having written the code yourself in the same session.

If review finds something genuinely blocking, fix it and re-review — don't merge and file a follow-up.

### If your merge touched the hook, re-vendor it

**Merging a change to the hook script does not deploy it.** `src/bin/standup-hook.ts` and everything
it bundles are _vendored_ — copied into each consuming workspace, by hand. Nothing re-runs that copy
for you, so merging alone leaves every installed copy executing the bundle it already has.

So: **if your diff touched the hook source, re-vendoring is part of that merge, not a follow-up.**
The procedure lives in the consuming workspace alongside its vendored copy, together with the
local-build recipe and the commands that verify what landed.

Why this is a written step rather than something to remember: a vendored artifact drifts silently.
The copy keeps working and says nothing, so the only symptom is callers being told something the
source disagrees with — which reads as a puzzling answer, not as a stale build. Freshness checks can
_detect_ that gap once it exists; re-vendoring as part of the merge is what stops it opening.

### Never leave a PR unwatched

**When you open a PR, immediately start something that waits on its CI** — a backgrounded
`gh pr checks <n> --watch` with a timeout, so it returns either when the checks finish or when the
timeout expires, whichever comes first. Then act on the result.

Without it, branches get opened and quietly forgotten: the work is done, the checks went green, and
nothing merges because everyone moved on. A PR that nobody is waiting on is indistinguishable from a
PR that failed.

### Green is not the same as right

When several PRs solve the same problem, **don't merge whichever one is green first.** A change that
does less will often pass more easily — precisely because it left something stale behind. Compare
what they actually do, and prefer the one that finishes the job even if it needs a fix first.

Real example: three PRs bumped a framework major. Two were green but bumped only the framework, not
its companion lint config — passing checks while quietly mismatched underneath. The third did the
full migration and failed, on a formatting nit. Merging on green would have picked a worse change.

### You do not have to be up to date with `main` to merge — do not chase it

A PR merges when its **required checks pass** and **git can merge it cleanly**. Being `BEHIND` `main`
does not block a merge, and `main` moving while you work does not invalidate your green run.

**What this means for you:**

- **Do not rebase onto `main` just to be current.** It is not required and it is not wanted. It burns
  a full CI cycle for no gain.
- **Only bring `main` in if you actually need to** — a genuine textual conflict blocking the merge, or
  a fix on `main` your work truly depends on.
- **If you do have to resolve a conflict: resolve it once, push, and hand back.** Do not re-pull
  `main` repeatedly to stay level with it. Chasing a moving branch can cost a dozen merges to land a
  single PR, and none of them buy anything.
- **Rebase, not merge**, if you do need to integrate — `main` requires linear history, so a merge
  commit still cannot land. When you do:
  - **Expect conflicts in shared files.** `package.json`, `package-lock.json` and config files are the
    usual casualties. Take `main`'s version of anything you didn't deliberately change, then re-apply
    only your own additions on top. **Never revert someone else's landed change to resolve a
    conflict** — if `main` upgraded a dependency, keep the upgrade.
  - **For a lockfile, regenerate rather than hand-merge.** `npm install` after the rebase.
  - **Re-run the full verification after rebasing, not just before.** You are now on code you have
    never tested against.

**The tradeoff you should understand, because it will routinely land on you.** Two PRs can each be
green, each be correct, and merge cleanly, and still **not work together** — one deletes a symbol the
other's test imports, or adds a guard that invalidates the other's fixtures. Git stays silent, because
the changes sit in different files. Nothing catches that combination before it lands; `main`'s own CI
catches it after.

**This is deliberate, and during a busy milestone it is the expected background rate rather than a
warning sign.** Neither PR is wrong. A semantic conflict between two independently-correct changes is
a normal integration event, and it gets _more_ common exactly when things are going well — many PRs
in flight, landing fast, against a moving `main`. The posture here is:

> `main` goes red → we notice → we put up a small follow-up PR that fixes it. That is cheap and easy.
> Taxing **every** open PR to prevent it costs far more than it saves.

**So bias towards speed while the queue is deep.** The alternative — every PR rebasing to stay level,
re-running the full pipeline each time — spends real build minutes on every open branch to avoid a
handful of cheap follow-ups, and it slows the queue precisely when the queue is the thing that
matters. Land the work; fix the seams after.

So: **if `main` is red and it wasn't you, don't panic and don't hunt for a culprit.** Read the first
lines of the failing CI step — this class is almost always diagnosable straight from there — and open
a fix PR. If your own PR goes red right after someone else merges, it is very likely this, and **it is
not your fault**.

**Required checks gate every merge.** `Build & test`, `Actionlint (required)` and
`Docker build (required)` must pass. "Green is not the same as right" applies in full.

### The final pass, once the queue drains

Biasing towards speed is only safe if the seams get inspected at the end. **When a milestone's PRs
have landed and nothing is in flight, do one deliberate pass over `main` as a whole** — not over any
individual diff, which is the thing per-PR CI already did.

**Why this pass exists, and what it is for.** Per-PR CI answers _is this change correct in
isolation_. It cannot answer _does the merge result work_, because no CI run ever has the merge result
in front of it until after the merge. Most of what escapes is invisible to a gate by construction:

- **A failure spanning changes that are individually fine** — an auth or config change that is correct
  in its own PR and breaks every caller once combined. Nothing is red; nothing textually conflicted.
- **A file whose diff hid itself.** A source file that acquires a NUL byte reads as binary, so review
  sees no diff at all while every check still passes. A diff stat that says `Bin` where a `.ts` should
  be is the tell.
- **A shared type or token that drifted.** One PR widens a union while other modules still carry the
  narrower value; each compiles in isolation, and they disagree once merged.

**What the pass actually is** — cheap, and mostly not novel work:

- **Run the full suite on the merge result**, not on a branch. This is the single highest-yield step.
- **Read the diff stat for the whole milestone** (`git diff --stat`). You are looking for surprises:
  a file that shouldn't be binary, a deletion nobody mentioned, a size that doesn't match the story.
- **Render the app and use it.** Load a page, sign in, click through the surfaces the milestone
  touched. Compiling is not the same claim as working, and the front end has exactly one honest test.
- **Where the work was user-facing, that render belongs in a `visual_review` artifact** rather than in
  someone's memory — see `needs_visual_review` and the merge gate in `docs/plans/SCHEMA.md` §1. An
  item inherits the flag from its repo when the caller does not set one, so **the repo row is where
  this is decided once** rather than per item. Two things follow, and both have bitten:
  - **A UI repo whose row says `false` gates nothing**, however front-end the work is — nothing infers
    the flag from a diff. Check the row, not your intent.
  - **The gate needs `visual_review.doc` set to be satisfiable at all.** Null means visual review is
    unavailable, so an item that needs one has no way through — turning the flag on without the doc
    wedges items instead of protecting them.

Anything this pass finds is a follow-up PR like any other. Finding something here is the process
working — it is the price of the speed above, paid once at the end instead of on every branch.

### Don't pull the ground out from under a running crew

**A worktree belongs to the agent working in it until that agent has reported.** Do not
`git worktree remove` it, push to its branch, or merge its PR while it is still live — it will keep
working against a directory that has been deleted out from under it, and it cannot tell your
interference apart from a rogue process.

Clean up worktrees only after the agent that owns one has finished. If you must take over a branch
mid-flight, expect the agent's report to be confused about what happened, and say plainly that it was
you.

### Don't tear down your own worktree either — sweep them instead

The rule above says a worktree is yours until you have reported. It is tempting to conclude that you
should therefore remove it _as_ you report. **Don't.** Two reasons, and the second is the one that
decides it:

- Your PR may come back with review findings, and the worktree is where you would address them.
- **You cannot verify your own teardown is safe at the moment you do it.** Your work is merged when
  someone merges it, which is after you have finished — so at teardown time the honest answer to "is
  this work on `main`?" is usually _not yet_.

So teardown is not a crew's job. It is a sweep, run against the base branch when the answer is
knowable:

```bash
node scripts/sweep-worktrees.mjs            # dry run: report only
node scripts/sweep-worktrees.mjs --apply    # remove what is provably safe
```

It removes a worktree only when it is clean, has no live process, and every file its branch changed
is already byte-identical on `origin/main` — the last of which is what recognises a **squash** merge.
`git branch --merged` does not: this repo squash-merges, so on the first run ancestry recognised 4 of
the 21 worktrees whose work was actually on `main`. It never deletes a branch ref, so every removal
is undone by `git worktree add <path> <branch>`.

**Why a sweep and not a convention.** On 2026-08-25 the checkout had accumulated 80 worktrees.
Several crews had torn theirs down unprompted; most had not. A convention only some follow is not a
convention — it is a bimodal mess that still needs a sweep, so the sweep is the whole mechanism and
crews are asked for nothing.

The sweep is also why the guards are re-checked immediately before each individual removal rather
than against a list gathered up front. On its first run two worktrees were clean when listed and
dirty seconds later when removal reached them; a list-then-delete pass would have destroyed that
work. This is the same hazard, and the same fix, as `scripts/sweep-scratch-databases.mjs`.

**The `refs/worktree-sweep/` namespace.** A worktree on a branch is reversible for free, because the
branch ref survives removal. A **detached** worktree is not — it has no branch, so removal drops the
only reference to its commit and the next `git gc --prune` collects it outright. Before removing a
detached worktree the sweep checks whether any existing ref already contains its commit
(`git for-each-ref --contains`):

- If one does, nothing is minted — the existing ref already keeps the commit alive, and the sweep's
  report says `reused, nothing new created`.
- If none does, the sweep mints `refs/worktree-sweep/<sha12>` pointing at the commit _before_ removing
  the worktree, and only removes if the mint succeeded. The report says `minted`.
- If the containment check itself fails — `git for-each-ref --contains` exits non-zero — the sweep
  cannot tell which of the above two cases it is in, so it refuses to remove the worktree at all and
  reports `could not determine whether any ref contains its commit`. This fails closed on purpose: a
  failed lookup is not evidence that some ref contains the commit, so treating it as if one did — and
  skipping the mint — would remove the worktree and drop the only reference to that commit on a guess.
  A worktree kept for this reason needs a person to check why the `git` call failed (e.g. a corrupt
  ref, a permissions problem, or the command running outside a git checkout) and either fix that and
  re-run the sweep, or remove the worktree by hand once satisfied the commit is safe to lose.

A ref under this namespace means: _this commit's only worktree was removed while nothing else
referenced it, and this ref is the one thing standing between it and garbage collection._ Restore it
with `git worktree add <path> refs/worktree-sweep/<sha12>` (the sweep prints this exact command on
every removal). Deleting one of these refs makes that commit collectable at the next `gc` — do it only
once you've confirmed the work is not needed (e.g. it is also reachable from a merged branch, or you
have deliberately decided to discard it).

**Nothing prunes this namespace, on purpose.** No timer, no auto-expiry. A ref here exists because a
commit had no other guardian; an automatic prune on an age threshold would silently re-introduce the
exact irreversibility the ref was minted to prevent — a rescue ref would seem to protect a commit while
quietly having an expiry date nobody was watching. Any cleanup of this namespace should be an explicit,
opt-in operator action (e.g. an on-demand check for which of these refs are now also reachable from a
merged branch, and therefore safe to drop), not something that runs unattended.

### Fast-forward the shared checkout before you rely on it

The shared checkout drifts, because worktrees are created from it but nothing pulls it. On
2026-08-25 it sat **29 commits behind** `origin/main` and lacked `scripts/run-tests.mjs` entirely, so
a crew that ran the suite there got `MODULE_NOT_FOUND` — a failure that reads as a broken repo rather
than a stale one.

Before working in the shared checkout, or creating a worktree from it:

```bash
git -C <shared checkout> fetch origin && git -C <shared checkout> merge --ff-only origin/main
```

`--ff-only` is deliberate: it refuses rather than creating a merge commit if the checkout has local
commits, which is a state worth noticing rather than papering over. **Do not** `git reset --mixed`
here — that is a Resilio-synced-repo protocol and this repo is not one; it would move the pointer
while leaving the working tree stale, which is precisely the failure above wearing a disguise.

Creating your worktree from `origin/main` explicitly (`git worktree add <path> -b <branch>
origin/main`) sidesteps the drift entirely, and is the better habit.

- **Branch from `main`, never from another PR's branch.** CI's `pull_request` trigger filters on
  `branches: [main]`, so a PR opened against a branch that is itself not `main` matches no event and
  runs **zero** checks — and a PR with no runs at all reads as quiet, not red, which is easy to miss
  when several agents are working in parallel here. No checks is not the same claim as checks passed.
  **That is not the only way to get zero checks, and it is not the most likely one. When no checks
  appear, check `mergeable` first** — `gh pr view <n> --json mergeable,mergeStateStatus` — because a
  PR that cannot merge runs nothing either, and the two are byte-identical from the outside. Several
  PRs merge per hour here, so a branch acquiring a conflict between opening and CI starting is
  routine, while a wrong base branch is a one-off mistake. Ruling out the base branch and then
  reaching for trigger filters or Actions rate limits is the expensive path, and it has been walked:
  the cheap question is whether the PR is mergeable at all. A doc line relies on someone remembering,
  which is exactly what failed, so this is also filed as intervention **I7** in
  `docs/plans/INTERVENTIONS.md` — the server can see both halves and say so.
  There is also a sharp corollary worth knowing before it happens: merging a parent PR with
  `--delete-branch` **auto-closes any PR still open against that branch**, and this cannot be undone
  by reopening or retargeting the closed PR — the only way out is a new PR opened from the same,
  unchanged branch against `main`. Never rebase onto `main` to try to recover it: an approval is
  granted against a specific set of commit shas, and a rebase mints a fresh set — so a rebase always
  needs a fresh approval to match, whatever the reason for rebasing.

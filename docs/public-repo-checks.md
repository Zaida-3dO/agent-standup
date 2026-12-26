# Keeping a public repository clean: the checks

The rules are in `CLAUDE.md`. This is how the check works, how to waive a line, and what every gate owes its reader.

**Exception: agent and crew codenames.** A crew member's working codename — an internal identity
assigned to a worker instance, never a real person, host, credential, or product name — is **shorthand,
not a secret**. It identifies no one and exposes nothing; there is nothing behind it to compromise, so
it does not belong in the same severity as the rest of this table. Apply it consistently:

- **In commit messages and pull-request bodies, a codename is fine.** Narrating who reviewed, found,
  or fixed something by its working name is not a finding, and does not need rewording, amending, or
  a rebase to remove.
- **In tracked files, prefer role over name** — "the review found," "an earlier pass fixed," rather
  than a codename — because a file is read long after the codename means anything to anyone. But a
  surviving instance is a **note**, worth cleaning up the next time that file is already being
  touched, not a blocker held on its own.
- **Everything else in this table is unchanged.** Credentials, PII, paths, hosts, and every other
  private project name are still an unqualified stop. This carve-out is about codenames specifically,
  not a general softening of what counts as private.

### The check that enforces the last rule

```bash
npm run check:external-refs     # every tracked file; runs in CI on every PR
```

<!-- external-ref-ok-next-line: naming the shapes it matches is the documentation; they are grammar, not real values -->

It matches **pattern shapes** — `today's`, `the old …`, `replaces`, `port of` — and deliberately
**never a list of the real values**, per the rule above.

**A green run means the recurring phrasings are absent. It does not mean the prose is clean** — and
the difference is worth knowing before you trust a tick. No shape matches a private proper noun
dropped into a sentence, or a sentence that only makes sense to someone who has seen a system this
repository does not contain. That gap is a **cost decision rather than an impossibility**: an
allowlist of the proper nouns this repository _is_ allowed to name would decide it while naming
nothing private, at the price of a list extended on every new dependency and heading, and of noise on
legitimate additions. The script's header records the reasoning. So the check is a backstop that
keeps the recurring phrasings from eating the attention **reading the diff** needs — not a substitute
for doing it.

**Recording a deliberate exception.** Some shapes have honest in-repo uses ("that commit is still in
the history"). Waive one line at a time, with a reason, in a comment the language already supports:

```markdown
<!-- external-ref-ok: why this one is really about this repository -->

// external-ref-ok-next-line: why this one is really about this repository
```

A waiver's own line is never scanned, so `external-ref-ok` covers the line it sits on and
`external-ref-ok-next-line` covers **that line and the next one with content** — blank lines between
are skipped, because Prettier inserts one after a standalone HTML comment in markdown, and a waiver
whose target shifts by a line silently excuses whatever lands in that position instead. A waiver covers the _whole_ line, so attach it precisely — on a long wrapped line it
can silence more than you meant, and the run summary reports how many matches the tree's waivers are
silencing so that creep stays visible.

**A `-next-line` waiver that covers no match fails the check.** Covering nothing means it has either
drifted off the line it was written for or outlived the text it excused, and both are worth
surfacing rather than leaving in place to absorb an unrelated line later. **Prefer the same-line
form** where the language allows it: it is anchored to the text it excuses rather than to a
position, so no formatter can separate the two.

**The reason is mandatory and must read as a phrase**, not padding — a waiver that says nothing fails
the check itself, so silencing it always costs an explanation that lands in the diff beside the text
it excuses. Prefer rewording: most matches are easier to fix than to justify.

### Every gating script ships a self-test

Any script used as a gate — the checks under `scripts/*.mjs` that CI runs on every PR — must ship a
test proving it **fails on a seeded violation**, not merely that it passes on clean input. A gate that
has only ever been proven to pass has never actually been run against the thing it exists to catch,
and a check that cannot fail is functionally a no-op with a green checkmark next to it.

That test must also **state plainly what a green result does, and does not, mean.** A check written
against a fixed set of known shapes can only certify the absence of those shapes — it was never taught
to look for anything else, and a shape it was never given cannot be caught by widening intent alone.
`scripts/check-external-refs.mjs` and its test (`tests/check-external-refs.test.ts`) are the precedent
to follow: the script's own header states outright that a green run means the recurring phrasings are
absent, not that the prose is clean, and the test both seeds a violation to prove the gate fires and
asserts the exemption lists stay exactly as narrow as intended.

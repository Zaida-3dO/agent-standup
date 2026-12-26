# Releasing

**Tagging is the whole CI release.** Push a `v*` tag (or run the Release workflow, which makes one)
and CI builds the Docker image, pushes it to ghcr.io, and publishes the GitHub Release. That is
everything CI does.

```bash
git tag -a v1.2.3 -m "v1.2.3 — what changed"
git push origin v1.2.3
```

### The npm package is published by hand, and CI must never try

`agent-standup` requires 2FA to publish. A CI runner cannot answer an OTP prompt, and the automation
token that would bypass 2FA is deliberately not used — removing the second factor is the one thing
that token is for, and this package is not giving it up so a job can run a few times a year.

So publishing the binary is a local, interactive step:

```bash
git checkout v1.2.3                                  # publish the tag's source, not a branch tip
npm ci
npm login                                            # interactive; answers the 2FA prompt
npm version "$(npm run -s version:from-tag v1.2.3)" --no-git-tag-version
npm publish                                          # prepack runs build:cli, so dist/ is this tag's
```

`npm version --no-git-tag-version` edits `package.json` in the working tree without committing or
tagging — **do not commit that change.** `package.json`'s checked-in `version` is not the source of
truth for what ships; the tag is, which is why no release depends on anyone remembering to bump it.

**After publishing, confirm the docs still describe a path that works.** This step is manual and
interactive, so nothing in CI observes it — a publish changes what `npm install agent-standup` gets
you, and no job anywhere notices that the docs describing it may now be wrong.

```bash
npm view agent-standup version                 # what the registry now serves
npm run check:doc-version-claims               # no document asserts a version that can rot
npx -y -p agent-standup standup --help         # the published artifact actually runs
```

`check:doc-version-claims` runs in CI too and is the part that cannot be forgotten, but it answers
only the narrow question — _do the docs state a number?_ It cannot tell you whether the install
instructions still work, which is why the third command is here: run it against a clean cache, and
prefer an empty directory for anything involving `--direct`, because a generated Prisma client lying
around elsewhere makes a broken install look healthy.

Both artefacts still take their version from one reading of one tag (MILESTONES.md #89) —
`scripts/version-from-tag.mjs` on this side, `docker/metadata-action`'s `type=semver` on the image
side. Only the triggering event differs.

⚠️ **Check who owns the name on the registry before the first publish.** The first successful publish
of an unclaimed name claims it permanently.

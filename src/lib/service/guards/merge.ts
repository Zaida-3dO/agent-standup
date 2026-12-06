// Guards — merge. See docs/plans/MILESTONES.md #18, SCHEMA.md §16:
//
//   | `merged` | Plus `commit_sha`; plus an approving `visual-review`
//   |          | artifact iff `needs_visual_review`; plus the
//   |          | `merge_authority` checks that name an objective fact
//   |          | (`pr`) or a stated rationale (`agent_judgement`). |
//
// **Merging never waits on a recorded approval or code review.** The board
// records reviews and merge approvals when someone chooses to record them; it
// does not ask for one to close work. `merge.requires_approving_code_review`
// and `merge.requires_authorisation` keep their ids (recorded rows quote
// them) and never nudge for a missing review or a missing person's
// decision, whatever the item's `merge_authority`.
//
// Five checks, one per clause, registered separately so a warning always
// names the specific clause it is about rather than one guard's ambiguous
// "no". All five `appliesTo` entering `merged`, matching SCHEMA.md §16's
// table, which reads by "Entering", not by a specific `(from, to)` pair.
// Missing merge evidence is process, so the clauses nudge (see
// `state-machine/guard.ts`'s header for the nudge/refusal split); only a
// stored value this file cannot read is refused.
//
// Reuses row #17's `artifact-tip.ts` primitives for the commit-sha question
// and `merge-review-round.ts` for the round-and-tip resolution of a review
// that IS recorded.
//
// **The severity clause reads the artifact the gate came to rest on**, not a
// separately-queried "latest review" — `./merge-findings.ts`. Resolving the
// approving row once and asking it several questions is what stops two
// clauses reasoning about two different artifacts.
import {
  guardNudged,
  guardOk,
  guardRejected,
  type Guard,
  type GuardInput,
} from "../state-machine/guard";
// Key name from the accepted-key table, not a literal — see
// `../state-machine/transition-fields.ts`.
import { TRANSITION_FIELD } from "../state-machine/transition-fields";
import { currentTipCommitSha, hasApproval, latestApprovalAtTip } from "./artifact-tip";
import { historicalVerificationSatisfies } from "./historical-verification";
// The reason floor is quoted by `./override-syntax.ts`, which builds the
// sentence that states it, so `MIN_REASON_LENGTH` is read there rather than
// here. One module reads the constant, so the number in the refusal cannot
// drift from the number enforced.
import { mergeOverrideSatisfies } from "./merge-override";
import { reviewEvidenceOverrideSatisfies } from "./review-evidence-override";
import {
  BLOCKING_SEVERITY_FLOOR,
  SEVERITY_GATED_VERDICT,
  blockingFindings,
  describeBlockingFindings,
} from "./merge-findings";
import {
  approvingArtifactAtCurrentRoundAndTip,
  resolveApprovingArtifactAtCurrentRoundAndTip,
} from "./merge-review-round";
import { requiresLinkedFollowUp } from "../../verdicts";
import { pullRequestHasMerged } from "./merge-pull-request";

const MERGE_AUTHORITIES = new Set(["pre_approved", "needs_approval", "agent_judgement", "pr"]);

// The nudged code-review branches below do not name the `merge_override`
// remedy sentence that `./override-syntax.ts` builds for the service-level
// overrides: a warning walls nothing, so it needs no escape hatch. An
// override recorded beforehand still silences the warning, where the
// satisfier lives.
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Requires evidence of a commit before an item can merge — SCHEMA.md §16's
 * "Plus `commit_sha`". `items` has no stored `commit_sha` column (§6 — "Store
 * facts, derive volatiles"; the fact lives on the `commit`-kind `Artifact`
 * row, exactly what `currentTipCommitSha` reads), so "has a commit_sha" is
 * "has at least one `commit` artifact" — the same tip primitive row #17
 * built, reused rather than reimplemented.
 *
 * **Proof, when missing, is a nudge rather than a refusal.** The board's job
 * is to point at the evidence worth recording, not to stand between finished
 * work and its closing entry. So the merge is applied and the answer says
 * what is absent. Proof can also be cheap on purpose: a caller holding a
 * sentence or the PR title supplies `merge_proof`, and a caller who knows
 * there is nothing to hold says `skip_proof: true` — an explicit decision
 * beats a warning nobody asked for, and both silence the nudge because the
 * caller has already engaged with the gap.
 */
export const mergeRequiresCommitGuard: Guard = {
  id: "merge.requires_commit",
  description:
    "Entering merged without a commit artifact recording the commit_sha nudges; merge_proof or skip_proof on the transition counts as proof.",
  appliesTo: (_from, to) => to === "merged",
  async check(input: GuardInput) {
    const tip = await currentTipCommitSha(input.db, input.item.id);
    if (tip) {
      return guardOk;
    }
    // `skip_proof` is read as exactly `true` on purpose: a truthy-but-not-
    // boolean value (a string, a number) is a call the schema does not
    // define, and treating it as a decision not to prove would apply the
    // caller's typo silently.
    if (input.fields[TRANSITION_FIELD.skip_proof] === true) {
      return guardOk;
    }
    if (isNonEmptyString(input.fields[TRANSITION_FIELD.merge_proof])) {
      return guardOk;
    }
    return guardNudged(
      "No commit_sha recorded for this item — the merge was applied without commit " +
        "evidence. Record a `commit` artifact for what shipped so the merged state names " +
        "it. On the next merge, proof may travel with the call: `fields: { merge_proof: ... }` " +
        "(a sentence, or the PR title, naming the change) or `fields: { skip_proof: true }` " +
        "when you know there is nothing to prove.",
    );
  },
};

/**
 * What this guard still says about a `code_review` on a merging item.
 *
 * **It requires no review.** Completing an item as merged never waits on a
 * recorded approving review: an item with no review, a review that has gone
 * stale against a newer round or commit, or one recorded as changes-required
 * all merge without a word from this clause. Reviews still happen and are
 * still recorded — the board simply does not stand between finished work and
 * its closing entry for want of one.
 *
 * What is kept is a consistency check on evidence that IS on the record. When
 * an approving review stands at the current round and tip
 * (`resolveApprovingArtifactAtCurrentRoundAndTip`), the severity clause below
 * grades its own findings against its own verdict, and a dead follow-up
 * bargain left behind by a historical verification is still named. Both are
 * statements about what a recorded review says, not demands for another one.
 *
 * The id keeps its original spelling on purpose. It is quoted by recorded
 * overrides and by `./override-syntax.ts`, and renaming it would orphan every
 * stored row that names it.
 */
export const mergeRequiresApprovingCodeReviewGuard: Guard = {
  // A string literal, deliberately, even though `./override-syntax.ts` holds
  // the same value as `MERGE_OVERRIDE_GUARD_ID` for the sentence that prints
  // it. `guards-registration.test.ts` finds every guard by scanning this
  // directory for an id assigned a string literal, and cannot resolve a
  // constant, so a reference here would make this guard invisible to the
  // check that proves the registry is complete. (Spelling the scanned
  // pattern out literally here would itself be matched by it.)
  // The two spellings are held in agreement by an assertion in
  // `review-evidence-override.test.ts`, which compares them directly.
  id: "merge.requires_approving_code_review",
  description:
    "Entering merged never requires a code_review; a recorded approving review standing at the current round and tip is still checked for severity findings that contradict its verdict.",
  appliesTo: (_from, to) => to === "merged",
  async check(input: GuardInput) {
    // ── Recorded alternatives to a review ─────────────────────────────────
    //
    // A `historical_verification`, a `merge_override` or a
    // `review_evidence_override` on the item each stand in for a review, so
    // when one is satisfied there is no review whose findings could be graded
    // and this clause has nothing to say. They are not a requirement being
    // met — none is needed — only recorded evidence this clause still
    // honours. See `./historical-verification.ts`, `./merge-override.ts` and
    // `./review-evidence-override.ts`.
    const historical = await historicalVerificationSatisfies(input.db, input.item.id);
    if (historical.satisfied) {
      return guardOk;
    }
    // A verification exists, but the item carries an `lgtm_with_followups`
    // whose bargain is not honoured. Named here rather than left to
    // `merge.requires_linked_followup`, because that guard resolves its
    // approval by round and tip and so cannot see a bargain that has fallen
    // out of qualification — which is precisely the case an inspection at a
    // higher round creates.
    if (historical.blockedByFollowUp) {
      return guardNudged(
        "This item has a code review that merged on the promise its findings would be done " +
          `separately, but ${historical.blockedByFollowUp}. A historical_verification records ` +
          "that shipped code was inspected; it does not discharge a promise a review already " +
          "made. The merge was applied — link a follow-up item that is still open now.",
      );
    }

    // ── The stated-reason override ────────────────────────────────────────
    //
    // Unlike the historical verification above this has no environment
    // window — see `./merge-override.ts`. Every use is a durable, attributed,
    // reasoned row rather than a request field that evaporates.
    const override = await mergeOverrideSatisfies(input.db, input.item.id);
    if (override.satisfied) {
      return guardOk;
    }

    // The same statement, made in the other kind: the kinds stay separate in
    // what they RECORD (a merge bypass versus a currency judgement) while
    // being interchangeable in what they SATISFY, so the count read
    // afterwards stays honest.
    const evidenceOverride = await reviewEvidenceOverrideSatisfies(input.db, input.item.id);
    if (evidenceOverride.satisfied) {
      return guardOk;
    }

    // **No approving review is not a finding.** The board records reviews; it
    // does not demand one to close work. An item with no `code_review`, or
    // with one that does not stand at the current round and tip, merges
    // without a word from this clause. What remains below is a consistency
    // check on a review that IS on the record and does stand.
    const resolution = await resolveApprovingArtifactAtCurrentRoundAndTip(
      input.db,
      input.item.id,
      "code_review",
    );
    const resolvedApproval = resolution.matched;
    if (resolvedApproval === null) {
      return guardOk;
    }

    // ── The severity clause ───────────────────────────────────────────────
    //
    // Graded against `resolvedApproval` — the very artifact the check above
    // came to rest on — and not against a separately-queried "latest
    // review". That is the whole point of resolving the row once: a second
    // query could grade a different artifact from the one being relied on,
    // which is the composition bug regressions (1) and (2) in this file's
    // header both were.
    //
    // **Placed last, after the override and the historical alternative have
    // already returned, and that ordering is deliberate.** When either
    // satisfies, no review is being relied on, so there is nothing here to
    // grade. An override recorded on an item that also carries a
    // `lgtm_with_nits` with a MEDIUM does skip this check — correctly, because
    // that is a named human judgement, permanently recorded and countable,
    // that the remaining findings do not block.
    const blocking = blockingFindings(resolvedApproval.verdict, resolvedApproval.findings);
    if (blocking.length > 0) {
      return guardNudged(
        `The approving code_review is ${SEVERITY_GATED_VERDICT}, which claims only nits remain, ` +
          `but it records ${blocking.length} finding${blocking.length === 1 ? "" : "s"} graded ` +
          `${BLOCKING_SEVERITY_FLOOR} or above:
${describeBlockingFindings(blocking)}
` +
          `A ${BLOCKING_SEVERITY_FLOOR}-or-worse finding under ${SEVERITY_GATED_VERDICT} blocks ` +
          "exactly as changes_required does — the verdict says the remainder is cosmetic and the " +
          "findings say otherwise. The merge was applied with these findings open. Either fix " +
          "them and get a re-review at the new commit, or, if they genuinely do not block this " +
          "change, re-review recording the verdict that matches what was found: lgtm if they are " +
          "not real, or lgtm_with_followups with a linked follow-up item if they are real but " +
          "belong in separate work. Do not simply re-grade the findings downward — that silences " +
          "this warning by rewriting the finding rather than answering it.",
      );
    }
    return guardOk;
  },
};

/**
 * Requires an approving `visual_review` artifact **iff** the item's
 * `needs_visual_review` flag is set — SCHEMA.md §16's "plus an approving
 * `visual-review` artifact iff `needs_visual_review`". An item that does not
 * need visual review has nothing for this guard to check, so it passes
 * unconditionally — the `iff` cuts both ways: required when the flag is set,
 * and *not* required (never checked at all) when it is not.
 *
 * Uses the tip-scoped `latestApprovalAtTip`, not the round-scoped helper
 * above, on purpose: SCHEMA.md §16 states this clause with no
 * `max(review_round)` qualifier, unlike the code-review clause immediately
 * before it in the same row — a plain "an approving `visual-review`
 * artifact", which reads as needing to be current for the item as it stands
 * now (the tip commit), not scoped to a review round that visual review does
 * not itself participate in incrementing.
 */
export const mergeRequiresVisualReviewGuard: Guard = {
  id: "merge.requires_visual_review",
  description:
    "Entering merged requires an approving visual_review artifact at the item's tip commit, when needs_visual_review is set.",
  appliesTo: (_from, to) => to === "merged",
  async check(input: GuardInput) {
    if (!input.item.needsVisualReview) {
      return guardOk;
    }
    const approvedAtAll = await hasApproval(input.db, input.item.id, "visual_review");
    if (!approvedAtAll) {
      return guardNudged(
        "This item needs visual review and has no approved visual_review artifact — the merge " +
          "was applied without one. Get it visually reviewed now; if the review finds " +
          "problems, reopen the item. " +
          // ── Naming the "this does not apply here" exit ──────────────────
          //
          // `needsVisualReview` is commonly set for a whole repo, so it also
          // lands on rows with nothing to look at — a release row, a CI
          // guard, a workflow change. The only exit this refusal used to
          // name was "produce an artifact", which on such a row means
          // recording a visual review nobody performed.
          //
          // That is not hypothetical. A session walking a finished board hit
          // this gate fourth in a chain, having already produced three
          // artifacts to clear the previous three, and stopped here — the
          // right call, and it reported that at that point it was producing
          // whatever the next guard asked for rather than recording review
          // events that happened. The same rows close honestly in one field
          // each, by correcting `needsVisualReview` rather than satisfying
          // it.
          //
          // `merge.requires_authorisation` already names its own standing-
          // grant escape, and that sentence is how the pattern was found at
          // all. This is the same sentence for this gate. It weakens
          // nothing: clearing the flag is a claim about whether the item has
          // a UI, recorded on the item and visible afterwards, not a
          // judgement that an unreviewed UI is fine to ship.
          "If this item has nothing to look at — a CI, release or workflow row — then the " +
          "requirement does not apply and the flag is what is wrong: clear it with " +
          "update_item {needsVisualReview: false} rather than recording a review nobody performed.",
      );
    }
    const atTip = await latestApprovalAtTip(input.db, input.item.id, "visual_review");
    if (!atTip) {
      const tip = await currentTipCommitSha(input.db, input.item.id);
      // The same "this requirement does not apply here" exit the
      // no-approval limb above already names.
      //
      // It was added there and not here, which left these two limbs telling
      // a caller on a row with nothing to look at that their only way out
      // was a re-review — of a UI that does not exist. A row whose
      // `needsVisualReview` was set repo-wide reaches THIS branch just as
      // easily as the one above: it only takes someone having recorded a
      // visual_review once, before the commit that is now the tip. Naming
      // one exit in one limb of a three-limbed guard is how a caller
      // concludes the gate is unsatisfiable rather than misconfigured.
      const doesNotApply =
        " If this item has nothing to look at — a CI, release or workflow row — then the " +
        "requirement does not apply and the flag is what is wrong: clear it with " +
        "update_item {needsVisualReview: false} rather than recording a review nobody performed.";
      return guardNudged(
        "The merge was applied with no current visual review. " +
          (tip
            ? `The most recent visual_review approval is not for the last recorded commit ` +
              `(${tip}) — "last recorded" because the tip is derived from this item's own commit ` +
              `artifacts, not from the repository. If the approval names a commit that is a ` +
              `DESCENDANT of that sha, nothing is stale and the ledger is simply behind: record ` +
              `a commit artifact at the reviewed commit. Otherwise the item has moved since it ` +
              `was visually approved — get it re-reviewed.`
            : "The most recent visual_review approval does not record which commit it applies to, " +
              "so it cannot be trusted against the current tip. Get it re-reviewed.") +
          doesNotApply,
      );
    }
    return guardOk;
  },
};

/**
 * The per-`merge_authority` checks — SCHEMA.md §16's "plus an auth check per
 * `merge_authority`".
 *
 *   - `pre_approved` and `needs_approval` — **nothing further is required.**
 *     Completing an item as merged never waits on a recorded person's
 *     decision, whichever of the two the item carries. A person may still
 *     record a `merge_approval` (`./merge-approval.ts`, SCHEMA.md §6e), and
 *     the artifact kind, its person-only rule and its commit pin are all
 *     unchanged; the merge guard does not read it.
 *   - `pr` — may merge only once the item's **newest** `pull_request`
 *     artifact reports `merged`. Unlike a decision the condition is an
 *     objective fact about a forge, so no click and no judgement satisfies it
 *     — only the PR actually landing does. `pre_approved` returns ok having
 *     checked nothing; this has something real to check.
 *
 *     Newest row only, and deliberately not tip-scoped — `./merge-pull-request.ts`
 *     carries both arguments.
 *   - `agent_judgement` — DECISIONS.md §9: "the agent decides at the gate
 *     ... and must record a one-line rationale". No schema column or event
 *     payload carries this yet — read the same way
 *     `blocked_reason`/`pause_reason` are read here: a caller-supplied field
 *     alongside the transition request, `merge_rationale`.
 *
 * The id keeps its spelling for the same reason the code-review guard does:
 * recorded refusals and events name it.
 */
export const mergeRequiresAuthorisationGuard: Guard = {
  id: "merge.requires_authorisation",
  description:
    "Entering merged checks the item's merge_authority: pr needs the pull request merged and agent_judgement a rationale; pre_approved and needs_approval need nothing recorded.",
  appliesTo: (_from, to) => to === "merged",
  async check(input: GuardInput) {
    const authority = input.item.mergeAuthority;
    if (!MERGE_AUTHORITIES.has(authority)) {
      return guardRejected(`Unrecognised merge_authority: ${authority}.`, { fields: ["state"] });
    }

    // Neither value asks for a recorded decision.
    if (authority === "pre_approved" || authority === "needs_approval") {
      return guardOk;
    }

    if (authority === "pr") {
      const pr = await pullRequestHasMerged(input.db, input.item.id);
      if (!pr.satisfied) {
        // Two different faults, two different remedies. A missing row is
        // usually bookkeeping — the PR exists and nobody recorded it — and
        // saying "merge your PR" to that caller sends them to look at a PR
        // that may already have merged. A row that says `open` is the real
        // condition being unmet.
        return guardNudged(
          pr.status === undefined
            ? "merge_authority is pr — the merged state was applied before the pull request " +
                "landed, and no pull_request artifact has been recorded for this item. If the " +
                "PR exists, record it with record_artifact (kind `pull_request`, the PR's " +
                "http(s) URL in `ref`); once it merges, record a NEW pull_request row with body " +
                "`merged`, since artifacts are append-only."
            : `merge_authority is pr — the merged state was applied before the pull request ` +
                `landed: the newest pull_request artifact reports \`${pr.status}\`` +
                `${pr.ref ? ` (${pr.ref})` : ""}. ` +
                (pr.status === "closed"
                  ? "A closed PR is not a merged one — if the work landed under a different PR, " +
                    "record that PR and its merge. "
                  : "") +
                "Merge the PR on the forge, then record a NEW pull_request row with body " +
                "`merged` — artifacts are append-only, so the row that opened it is never " +
                "edited. Nothing substitutes for that fact: it is about the PR, not a decision " +
                "anyone can make on the board.",
        );
      }
      return guardOk;
    }

    // agent_judgement
    if (!isNonEmptyString(input.fields[TRANSITION_FIELD.merge_rationale])) {
      return guardNudged(
        "merge_authority is agent_judgement, which commits to a recorded one-line rationale — " +
          "none was supplied, so this merge went through with no stated reason. Record a note " +
          "saying why you decided to merge, and put `merge_rationale` on the next merge.",
      );
    }
    return guardOk;
  },
};

/**
 * The states in which a follow-up item is **not** a real commitment to do the
 * work: it is finished one way or another, or explicitly abandoned. Linking
 * one of these would satisfy the letter of `lgtm_with_followups` while
 * defeating the whole point — the deferred findings would be attached to
 * something nobody is ever going to pick up.
 *
 * `merged` and `research_done` are included alongside `wont_do` and
 * `cancelled` for the same reason even though they are successes: work that
 * has already shipped cannot absorb findings raised after it shipped.
 */
const CLOSED_ITEM_STATES: ReadonlySet<string> = new Set([
  "merged",
  "research_done",
  "wont_do",
  "cancelled",
]);

interface FollowUpItemRow {
  id: string;
  state: string;
}

/**
 * Requires a linked follow-up item when — and only when — the approval this
 * merge is resting on carries the `lgtm_with_followups` verdict (SCHEMA.md
 * §6a).
 *
 * **What the verdict buys, and what it has to cost.** `lgtm_with_followups`
 * exists so that a finding which is real but not blocking *this* change does
 * not cost a whole extra review round: the change merges as it stands, and
 * the finding is done separately. That bargain is only honest if
 * "separately" is a thing that exists. Left to whoever remembers, this
 * becomes the verdict everyone reaches for to skip a round — it is strictly
 * cheaper than every alternative and nothing checks the other half — and the
 * follow-ups quietly never happen. The system would then have a verdict whose
 * observable effect is "merge without finishing the review", which is exactly
 * what tiering was meant to prevent.
 *
 * **Enforced at the merge, not at the write.** Recording the verdict is a
 * reviewer stating an opinion, and blocking that would mean a reviewer cannot
 * say what they found until someone has filed the follow-up. Spending it is
 * the irreversible step, so that is where the follow-up has to be real. This
 * also keeps the rule enforceable against history: an imported artifact can
 * carry the verdict without a link, and it simply cannot be used to merge
 * until one is attached.
 *
 * **Three distinct rejections, not one.** Missing link, dangling link, and
 * link-to-something-already-closed are different mistakes with different
 * fixes, and a guard that answered all three with one message would make the
 * caller guess which.
 *
 * **Why this guard is not the whole of the `lgtm_with_followups`
 * obligation.** This guard resolves the approval it reasons about through
 * `approvingArtifactAtCurrentRoundAndTip`, which qualifies on **round and
 * tip**. "No qualifying approval" is therefore not the same claim as "no
 * approval": an honest `lgtm_with_followups` stops qualifying the moment
 * either axis moves, and this guard then correctly says nothing, because the
 * artifact it would reason about is not the one the merge is resting on.
 *
 * What made that safe was that the same non-qualification also refused the
 * merge outright at `merge.requires_approving_code_review` — so an
 * unqualified bargain could never actually reach a merge. An alternative
 * satisfier for that clause removes the backstop, and `currentReviewRound`
 * being `MAX(review_round)` across *every* artifact kind means a verification
 * recorded at a higher round demotes the review by itself. So the
 * verification path re-checks the obligation at its own source
 * (`historical-verification.ts`'s `unhonouredFollowUpBargain`) rather than
 * assuming this guard covers it. Kept there and not widened here on purpose:
 * this guard's contract is "the approval the merge rests on", and broadening
 * it to any approval ever recorded would change what it means for the
 * ordinary review path too.
 */
export const mergeRequiresLinkedFollowUpGuard: Guard = {
  id: "merge.requires_linked_followup",
  description:
    "Entering merged on an lgtm_with_followups approval requires that approval to link a live follow-up item.",
  appliesTo: (_from, to) => to === "merged",
  async check(input: GuardInput) {
    // Deliberately the SAME artifact `merge.requires_approving_code_review`
    // accepts — resolved by the shared helper rather than re-queried here —
    // so this guard can never be reasoning about a different artifact from
    // the one the merge is actually resting on. If no approval qualifies,
    // this guard has nothing to say: that item is already refused by
    // `merge.requires_approving_code_review`, and a second rejection naming
    // the same cause would only obscure it.
    const approval = await approvingArtifactAtCurrentRoundAndTip(
      input.db,
      input.item.id,
      "code_review",
    );
    if (!approval || !requiresLinkedFollowUp(approval.verdict)) {
      return guardOk;
    }

    if (!approval.followUpItemId) {
      return guardNudged(
        "The approving code_review is lgtm_with_followups, which merges without a further " +
          "review round only because its findings are recorded as separate work — but no " +
          "follow-up item is linked to it. The merge was applied on that bargain: create the " +
          "follow-up and link it now, or re-review at a verdict that matches what was " +
          "actually found.",
      );
    }

    const rows = await input.db.$queryRawUnsafe<FollowUpItemRow[]>(
      `SELECT "id", "state" FROM "Item" WHERE "id" = $1`,
      approval.followUpItemId,
    );
    const followUp = rows[0];
    if (!followUp) {
      // Reachable despite the foreign key: `Artifact.followUpItemId` is
      // `ON DELETE SET NULL`, so a deleted item nulls the link rather than
      // leaving it dangling — but a row read in one transaction can still
      // race a delete in another, and a guard that assumed the FK made this
      // impossible would throw on `undefined` instead of refusing.
      return guardNudged(
        `The approving code_review links follow-up item ${approval.followUpItemId}, which no ` +
          "longer exists. The merge was applied — link a follow-up item that does.",
      );
    }
    if (CLOSED_ITEM_STATES.has(followUp.state)) {
      return guardNudged(
        `The approving code_review links follow-up item ${followUp.id}, which is already ` +
          `${followUp.state} — a closed item cannot carry findings raised after it closed. ` +
          "The merge was applied — link a follow-up that is still open.",
      );
    }
    return guardOk;
  },
};

/** All five merge guards, for the registration module to install in one call. */
export const MERGE_GUARDS: readonly Guard[] = [
  mergeRequiresCommitGuard,
  mergeRequiresApprovingCodeReviewGuard,
  mergeRequiresVisualReviewGuard,
  mergeRequiresAuthorisationGuard,
  mergeRequiresLinkedFollowUpGuard,
];

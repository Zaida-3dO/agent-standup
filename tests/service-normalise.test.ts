// The normalising step in front of the schemas: what it rewrites, and what it
// must leave alone so the schema still refuses it. Pure; never skips.
import { describe, expect, it } from "vitest";
import { normaliseInput } from "@/lib/service/normalise";
import { encodeLeaseKey } from "@/lib/lease-key";

const key = encodeLeaseKey({
  rootSessionId: "root",
  sessionId: "s1",
  holderType: "agent",
  holderId: "a1",
});

const done = { shipped: ["Limit added"], not_done: [], watch_for: [] };
const checked = { ...done, user_facing: false, how_verified: "Hit it" };
const seen = { ...done, user_facing: true, what_to_test: [{ text: "Open it." }] };
const dropped = { not_done: [], watch_for: [], decision: "Not worth it" };

/** A completion whose summary has one slip and no other. */
const slip = (
  given: Record<string, unknown>,
  read: Record<string, unknown>,
  to = "merged",
): [string, Record<string, unknown>, Record<string, unknown>] => [
  "complete_item",
  { id: "i", to, summary: given },
  { id: "i", to, summary: read },
];

/** `[operation, input, the input the schema is handed]`; `same` = untouched. */
const CASES: [string, Record<string, unknown>, Record<string, unknown> | "same"][] = [
  ["create_work", { projectId: "p" }, { projectId: "p", type: "task" }],
  ["create_work", { taskId: "t" }, { taskId: "t", type: "subtask" }],
  ["create_work", { title: "x" }, "same"],
  ["create_work", { projectId: "p", taskId: "t" }, "same"],
  [
    "create_task",
    { area: "web", areas: ["infra", "web"], originPersonId: "u" },
    { areas: ["web", "infra"], originPersonId: "u", originType: "person" },
  ],
  ["create_task", { area: "web", areas: ["infra"] }, "same"],
  [
    "claim",
    { itemId: "i", role: "builder", sessionId: "s1", holderType: "session" },
    { itemId: "i", role: "builder", sessionId: "s1", holderType: "agent", holderId: "s1" },
  ],
  ["claim", { itemId: "i", role: "builder" }, "same"],
  [
    "ownership",
    { action: "release", itemId: "i", leaseKey: key, holderId: "a1", reason: "done" },
    { action: "release", itemId: "i", sessionId: "s1", holderId: "a1" },
  ],
  // Whose claim is meant is for the release to check, and a force is refused.
  ["ownership", { action: "release", itemId: "i", sessionId: "s1", holderId: "a2" }, "same"],
  ["ownership", { action: "release", itemId: "i", sessionId: "s1", force: true }, "same"],
  slip({ shipped: done.shipped, user_facing: false, how_verified: "Hit it" }, checked),
  slip({ ...checked, shipped: "Limit added" }, checked),
  slip({ ...seen, what_to_test: "Open it." }, seen),
  slip({ ...checked, user_facing: "false" }, checked),
  slip(dropped, { ...dropped, shipped: [] }, "wont_do"),
  ["create_task", { areas: "web" }, { areas: ["web"] }],
  // Only an agent claiming under its own session id is known to be one.
  ["claim", { itemId: "i", role: "builder", sessionId: "s1", holderId: "u" }, "same"],
  // Names every object inherits are not words in any table.
  ["record_artifact", { artifactKind: "constructor", body: "b" }, "same"],
  ["claim", { itemId: "i", role: "constructor", leaseKey: "k" }, "same"],
  ["transition_item", { id: "i", to: "constructor", fields: { constructor: 1 } }, "same"],
  ["transition_item", { id: "i", to: "merged", constructor: 1 }, "same"],
  // A key naming another session is two answers, so it stays to be refused.
  ["release", { itemId: "i", sessionId: "s2", leaseKey: key }, "same"],
  ["record", { action: "note", itemId: "i", body: "b", findings: [] }, "same"],
  [
    "record_artifact",
    { artifactKind: "check_run", body: "Success", headline: "h" },
    { artifactKind: "check_run", body: "passing" },
  ],
  ["record_artifact", { artifactKind: "pull_request", body: "merged via squash" }, "same"],
  [
    "complete_item",
    {
      itemId: "i",
      to: "Merged",
      summary: { ...done, user_facing: true, how_verified: "Open the page.", decision: "n/a" },
    },
    {
      id: "i",
      to: "merged",
      summary: { ...done, user_facing: true, what_to_test: [{ text: "Open the page." }] },
    },
  ],
  [
    "complete_item",
    { to: "merged", shipped: ["Limit added (#12)"], how_verified: "Hit it" },
    { to: "merged", summary: { ...done, user_facing: false, how_verified: "Hit it" } },
  ],
  [
    "complete_item",
    { to: "merged", summary: { ...done, user_facing: false, how_verified: "Ran PR #12" } },
    "same",
  ],
  // Delivery claimed on a non-delivery close is left for the summary check.
  ["complete_item", { to: "merged", summary: "nothing" }, "same"],
];

describe("normaliseInput", () => {
  it.each(CASES)("%s %j", (operation, input, expected) => {
    const result = normaliseInput(operation, input, {});
    if (expected === "same") {
      expect(result.input).toEqual(input);
    } else {
      expect(result.input).toEqual(expected);
      expect(result.filled.length).toBeGreaterThan(0);
    }
  });
});

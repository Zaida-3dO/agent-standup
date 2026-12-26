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
    { action: "release", itemId: "i", sessionId: "s1" },
  ],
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

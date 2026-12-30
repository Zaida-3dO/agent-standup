// The summaries guard, wired into a real transition against real Postgres.
// See docs/plans/MILESTONES.md #21, SCHEMA.md §5, §16.
//
// `tests/summaries.test.ts` proves the pure validators in isolation; this
// file proves the guard actually stops (or allows) a real
// `applyTransition` call into a completed state, and that the similarity
// check reads real `events` rows for the item rather than a hand-built
// list — the one thing the pure suite cannot exercise on its own. Same
// real-Postgres, TEST_DATABASE_URL-gated pattern as
// `tests/state-machine-transition.test.ts`.
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { GuardRegistry, applyTransition, rehearseTransition } from "@/lib/service/state-machine";
import { summaryRequiredGuard } from "@/lib/service/summaries";
import {
  DECISION_CHAR_CAP,
  HOW_VERIFIED_CHAR_CAP,
  hardCap,
  SHIPPED_CHAR_CAP,
  SHIPPED_MAX,
} from "@/lib/service/summaries/validate";
import {
  defineOperation,
  isServiceError,
  prismaTransactionRunner,
  ServiceRuntime,
} from "@/lib/service";
import { OPERATION_REGISTRY } from "@/lib/service/registry";
import { defaultSnapshot } from "@/lib/settings";
import type { ServiceContext } from "@/lib/service/context";
import { z } from "zod";
import { createTestPrismaClient } from "./helpers/test-prisma-client";
import {
  createMigratedScratchDatabase,
  dropScratchDatabase,
  scratchDatabaseName,
} from "./helpers/scratch-db";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const describeIfDb = testDatabaseUrl ? describe : describe.skip;

describeIfDb("the summaries guard, against Postgres", () => {
  const dbName = scratchDatabaseName("summaries_guard");
  let scratchUrl: string;
  let prisma: PrismaClient;
  let runtime: ServiceRuntime;

  beforeAll(async () => {
    scratchUrl = (await createMigratedScratchDatabase(testDatabaseUrl!, dbName)).url;
    prisma = createTestPrismaClient(scratchUrl);
    await prisma.area.create({ data: { id: "web", displayName: "web" } });

    runtime = new ServiceRuntime({
      transaction: prismaTransactionRunner(prisma),
      resolveSnapshot: async () => defaultSnapshot(),
    });
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await dropScratchDatabase(testDatabaseUrl!, dbName);
  });

  afterEach(async () => {
    await prisma.event.deleteMany({});
    await prisma.item.deleteMany({});
  });

  let taskCounter = 0;
  async function createTask(state = "executing"): Promise<string> {
    taskCounter += 1;
    const id = `task-${taskCounter}`;
    await prisma.item.create({
      data: {
        id,
        kind: "task",
        title: `Task ${taskCounter}`,
        body: "body",
        state: state as never,
        originType: "person",
        area: "web",
        mergeAuthority: "needs_approval",
      },
    });
    return id;
  }

  async function addNoteEvent(itemId: string, body: string): Promise<void> {
    await prisma.event.create({
      data: { itemId, actorType: "system", type: "note", payload: {}, body },
    });
  }

  async function readState(itemId: string): Promise<string> {
    const row = await prisma.item.findUniqueOrThrow({ where: { id: itemId } });
    return row.state;
  }

  function registryWithSummaryGuard(): GuardRegistry {
    const reg = new GuardRegistry();
    reg.register(summaryRequiredGuard);
    return reg;
  }

  function callTransition(
    kind: "rehearse" | "apply",
    itemId: string,
    to: string,
    reg: GuardRegistry,
    fields?: Record<string, unknown>,
  ) {
    const opName = `test_summary_transition_${kind}_${Math.random().toString(36).slice(2)}`;
    const op = defineOperation({
      name: opName,
      kind: "write",
      summary: "test",
      input: z.object({}).strict(),
      async handler(ctx: ServiceContext) {
        return kind === "rehearse"
          ? rehearseTransition(ctx, { itemId, to, fields }, reg)
          : applyTransition(ctx, { itemId, to, fields }, reg);
      },
    });
    const registry = OPERATION_REGISTRY as unknown as Record<string, unknown>;
    registry[opName] = op;
    return runtime.call(opName, {}).finally(() => {
      delete registry[opName];
    });
  }

  const validSummary = {
    shipped: ["Delivered the summaries guard."],
    not_done: [],
    user_facing: false,
    how_verified: "Ran the guard against a scratch database and inspected the rejection fields.",
    watch_for: [],
  };

  /**
   * The summary shape the non-delivery closes need: no `shipped`, and a
   * `decision` saying why. Deliberately a separate fixture rather than a
   * spread of `validSummary` with `shipped` blanked, so a reader sees the
   * two shapes side by side — they are different claims, not one shape with
   * a field switched off.
   */
  const validNonDeliverySummary = {
    shipped: [],
    decision: "Duplicate of the guard-registration row, which already covers this check.",
    not_done: [],
    user_facing: false,
    how_verified: "Read both rows and confirmed the other one carries the whole change.",
    watch_for: [],
  };

  describe("applies only when entering a completed state", () => {
    it("does not fire on a non-completed target — the transition succeeds with no summary supplied", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      await callTransition("apply", id, "in_review", reg); // no summary field at all
      expect(await readState(id)).toBe("in_review");
    });

    it("refuses entering 'merged' with no summary field at all", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const error = (await callTransition("apply", id, "merged", reg).catch((e: unknown) => e)) as {
        code?: string;
        guard?: string;
      };
      expect(error.code).toBe("guard_rejected");
      expect(error.guard).toBe("summaries.required_and_valid");
      expect(await readState(id)).toBe("executing");
    });

    // The refusal a caller reads when they supplied nothing has to name the
    // fields, and specifically must not describe the `user_facing`
    // conditional as "the branch it forces": `branch` is a real column on
    // this same item, and a caller completing an item is thinking about the
    // git branch it merged — so that phrasing is read as a request for that
    // column and sends them to supply the wrong field.
    //
    // Fails if the message reverts to naming a branch rather than naming
    // `what_to_test` and `how_verified` outright.
    it("names the conditional fields rather than calling them a branch", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const error = (await callTransition("apply", id, "merged", reg).catch((e: unknown) => e)) as {
        message?: string;
      };
      expect(error.message).toContain("what_to_test");
      expect(error.message).toContain("how_verified");
      // The ambiguous word must not appear at all — it is the only reading
      // that costs the caller a wasted round trip.
      expect(error.message).not.toContain("branch");
    });

    // The caps are part of the contract this refusal is already explaining,
    // and a cap the message omits is discoverable only by being refused for
    // exceeding it. Asserted against the constants rather than the literal
    // numbers so the message cannot drift from what the validator enforces.
    //
    // Fails if the caps are dropped from either branch of the message.
    it("states the character caps for the fields it asks for", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const error = (await callTransition("apply", id, "merged", reg).catch((e: unknown) => e)) as {
        message?: string;
      };
      // The delivery branch asks for `shipped`, so it states `shipped`'s
      // count range and per-entry cap, and `how_verified`'s cap.
      expect(error.message).toContain(String(SHIPPED_CHAR_CAP));
      expect(error.message).toContain(String(SHIPPED_MAX));
      expect(error.message).toContain(String(HOW_VERIFIED_CHAR_CAP));
    });

    it("states the decision cap when closing as a non-delivery state", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const error = (await callTransition("apply", id, "wont_do", reg).catch(
        (e: unknown) => e,
      )) as {
        message?: string;
      };
      // The non-delivery branch asks for `decision`, so it states that cap
      // and not `shipped`'s — the field it explicitly says must be empty.
      expect(error.message).toContain(String(DECISION_CHAR_CAP));
    });

    it("allows entering 'merged' with a valid summary supplied", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      await callTransition("apply", id, "merged", reg, { summary: validSummary });
      expect(await readState(id)).toBe("merged");
    });

    it("applies to each of the four completed states, with the shape that state requires", async () => {
      // The guard fires on all four; what a valid summary *is* differs
      // between the two halves. `merged` and `research_done` assert
      // delivery and take `shipped`; `wont_do` and `cancelled` assert the
      // opposite and take `decision`.
      const reg = registryWithSummaryGuard();
      for (const to of ["merged", "research_done"]) {
        const id = await createTask("executing");
        await callTransition("apply", id, to, reg, { summary: validSummary });
        expect(await readState(id)).toBe(to);
      }
      for (const to of ["wont_do", "cancelled"]) {
        const id = await createTask("executing");
        await callTransition("apply", id, to, reg, { summary: validNonDeliverySummary });
        expect(await readState(id)).toBe(to);
      }
    });

    it("refuses a wont_do close that claims a delivery in shipped", async () => {
      // The corrosive case this split exists to remove, asserted from the
      // other side. A rule requiring `shipped` everywhere would force this
      // exact shape, so it has to be refused rather than merely tolerated.
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const error = (await callTransition("apply", id, "wont_do", reg, {
        summary: {
          ...validNonDeliverySummary,
          shipped: ["Identified as a duplicate of the open-loop writes row."],
        },
      }).catch((e: unknown) => e)) as { code?: string; fields?: string[] };
      expect(error.code).toBe("guard_rejected");
      expect(error.fields).toContain("shipped");
      expect(await readState(id)).toBe("executing");
    });

    it("refuses a wont_do close with no decision, and says so in the refusal", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const error = (await callTransition("apply", id, "wont_do", reg, {
        summary: { ...validNonDeliverySummary, decision: undefined },
      }).catch((e: unknown) => e)) as { code?: string; fields?: string[]; message?: string };
      expect(error.code).toBe("guard_rejected");
      expect(error.fields).toContain("decision");
      expect(await readState(id)).toBe("executing");
    });

    it("still refuses a merged close with no shipped entries", async () => {
      // The guarantee the split must not weaken. A delivery close without
      // outcomes is exactly as invalid as it was before.
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const error = (await callTransition("apply", id, "merged", reg, {
        summary: { ...validSummary, shipped: [] },
      }).catch((e: unknown) => e)) as { code?: string; fields?: string[] };
      expect(error.code).toBe("guard_rejected");
      expect(error.fields).toContain("shipped");
      expect(await readState(id)).toBe("executing");
    });
  });

  describe("shape rejection blocks a real transition — AC1/AC2/AC3 end to end", () => {
    it("refuses a shipped entry over the character cap and writes nothing", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const badSummary = { ...validSummary, shipped: ["x".repeat(hardCap(SHIPPED_CHAR_CAP) + 1)] };
      const error = await callTransition("apply", id, "merged", reg, { summary: badSummary }).catch(
        (e: unknown) => e,
      );
      expect((error as { code?: string }).code).toBe("guard_rejected");
      expect((error as { fields?: string[] }).fields).toContain("shipped");
      expect(await readState(id)).toBe("executing");
    });

    it("rehearsal reports the same rejection without writing anything", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const outcome = (await callTransition("rehearse", id, "merged", reg, {
        summary: { ...validSummary, shipped: [] },
      })) as { allowed: boolean; rejection?: { guard: string } };
      expect(outcome.allowed).toBe(false);
      expect(outcome.rejection?.guard).toBe("summaries.required_and_valid");
      expect(await readState(id)).toBe("executing");
    });
  });

  describe("similarity check reads real events rows for the item — AC4", () => {
    it("refuses a shipped entry that is a near-verbatim paste of a prior event's body", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      await addNoteEvent(
        id,
        "error connecting to database pool timeout after thirty seconds retry attempt three",
      );
      const pasted = {
        ...validSummary,
        shipped: [
          "error connecting to database pool timeout after thirty seconds retry attempt three.",
        ],
      };
      const error = await callTransition("apply", id, "merged", reg, { summary: pasted }).catch(
        (e: unknown) => e,
      );
      expect((error as { code?: string }).code).toBe("guard_rejected");
      expect((error as { fields?: string[] }).fields).toContain("shipped[0]");
      expect(await readState(id)).toBe("executing");
    });

    it("allows a shipped entry that genuinely differs from every prior event, even on the same item", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      await addNoteEvent(id, "error connecting to database pool timeout after thirty seconds");
      const distinctSummary = {
        ...validSummary,
        shipped: ["Added the summaries guard and its similarity check."],
      };
      await callTransition("apply", id, "merged", reg, { summary: distinctSummary });
      expect(await readState(id)).toBe("merged");
    });

    it("only compares against THIS item's events, not another item's", async () => {
      const reg = registryWithSummaryGuard();
      const other = await createTask("executing");
      await addNoteEvent(
        other,
        "error connecting to database pool timeout after thirty seconds retry attempt three",
      );
      const id = await createTask("executing");
      // No event on `id` itself — the same near-verbatim text as `other`'s
      // event should NOT be flagged, because the similarity check is
      // scoped per-item (SCHEMA.md §5: "any events row for this item").
      const summary = {
        ...validSummary,
        shipped: [
          "error connecting to database pool timeout after thirty seconds retry attempt three.",
        ],
      };
      await callTransition("apply", id, "merged", reg, { summary });
      expect(await readState(id)).toBe("merged");
    });
  });

  describe("service-layer citizenship", () => {
    it("a guard rejection here is a real ServiceError, same taxonomy as every other guard", async () => {
      const reg = registryWithSummaryGuard();
      const id = await createTask("executing");
      const error = await callTransition("apply", id, "merged", reg).catch((e: unknown) => e);
      expect(isServiceError(error)).toBe(true);
    });
  });
});

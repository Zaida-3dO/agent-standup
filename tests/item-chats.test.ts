// Item chats (`chat_link`): the operation through its HTTP route, and the list
// the item's detail read answers, against a real Postgres. Skips without
// TEST_DATABASE_URL, like every other DB-backed file here.
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authenticatedRequest, stubAuthEnvironment } from "./helpers/authenticated-requests";
import { createTestPrismaClient } from "./helpers/test-prisma-client";
import {
  createMigratedScratchDatabase,
  dropScratchDatabase,
  scratchDatabaseName,
} from "./helpers/scratch-db";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const describeIfDb = testDatabaseUrl ? describe : describe.skip;

describeIfDb("item chats against Postgres", () => {
  beforeAll(stubAuthEnvironment);

  const dbName = scratchDatabaseName("item_chats");
  let prisma: PrismaClient;
  let itemsRoute: typeof import("@/app/api/items/route");
  let chatsRoute: typeof import("@/app/api/items/[id]/chats/route");
  let detailRoute: typeof import("@/app/api/items/[id]/detail/route");

  beforeAll(async () => {
    const scratch = await createMigratedScratchDatabase(testDatabaseUrl!, dbName);
    // `service/live.ts` reads DATABASE_URL on module load.
    process.env.DATABASE_URL = scratch.url;
    itemsRoute = await import("@/app/api/items/route");
    chatsRoute = await import("@/app/api/items/[id]/chats/route");
    detailRoute = await import("@/app/api/items/[id]/detail/route");
    prisma = createTestPrismaClient(scratch.url);
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await dropScratchDatabase(testDatabaseUrl!, dbName);
  });

  const BASE = "http://localhost/api/items";
  const json = (url: string, body: unknown) =>
    authenticatedRequest(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const params = (id: string) => ({ params: Promise.resolve({ id }) });

  async function createItem(title: string): Promise<string> {
    const response = await itemsRoute.POST(
      json(BASE, { title, body: "x", area: "item-chats", originType: "auto" }),
    );
    expect(response.status).toBe(201);
    return ((await response.json()) as { item: { id: string } }).item.id;
  }

  const post = (id: string, body: unknown) =>
    chatsRoute.POST(json(`${BASE}/${id}/chats`, body), params(id));

  async function chatsOf(id: string): Promise<unknown[]> {
    const response = await detailRoute.GET(
      authenticatedRequest(`${BASE}/${id}/detail`),
      params(id),
    );
    return ((await response.json()) as { detail: { chats: unknown[] } }).detail.chats;
  }

  const CHAT = { app: "desktop-app", machine: "laptop", chatId: "chat-1" };

  it("links a chat, keeps one row when linked again, and unlinks it", async () => {
    const id = await createItem("Linked");
    expect((await post(id, { ...CHAT, title: "First title" })).status).toBe(200);
    expect(await chatsOf(id)).toEqual([{ ...CHAT, title: "First title" }]);

    // A title left out keeps the stored one; a new one replaces it.
    await post(id, CHAT);
    expect(await chatsOf(id)).toEqual([{ ...CHAT, title: "First title" }]);
    await post(id, { ...CHAT, title: "Second title" });
    expect(await chatsOf(id)).toEqual([{ ...CHAT, title: "Second title" }]);

    const unlinked = await post(id, { ...CHAT, action: "unlink" });
    expect(((await unlinked.json()) as { changed: boolean }).changed).toBe(true);
    expect(await chatsOf(id)).toEqual([]);
    const again = await post(id, { ...CHAT, action: "unlink" });
    expect(((await again.json()) as { changed: boolean }).changed).toBe(false);
  });

  it("refuses what could not go into a link, and an item that is not there", async () => {
    const id = await createItem("Refusals");
    const refused: unknown[] = [
      { ...CHAT, chatId: "../new" },
      { ...CHAT, app: "desktop app" },
      { ...CHAT, machine: "lap\u0007top" },
      { ...CHAT, extra: true },
      { app: "desktop-app", machine: "laptop" },
      "not json",
    ];
    for (const body of refused) {
      expect((await post(id, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await chatsOf(id)).toEqual([]);
    expect((await post("00000000-0000-4000-8000-000000000000", CHAT)).status).toBe(404);
  });

  it("refuses the chat past the most an item can hold, but still updates one it has", async () => {
    const id = await createItem("Full");
    await prisma.itemChat.createMany({
      data: Array.from({ length: 50 }, (_, index) => ({
        itemId: id,
        app: "desktop-app",
        machine: "laptop",
        chatId: `chat-${index}`,
      })),
    });
    expect((await post(id, { ...CHAT, chatId: "chat-new" })).status).toBe(400);
    expect((await post(id, { ...CHAT, title: "Still writable" })).status).toBe(200);
    expect(await chatsOf(id)).toHaveLength(50);
  });
});

// Records that a chat in a framing app belongs to an item (docs/embedding.md),
// or takes that record away. One row per (item, app, machine, chat), so
// linking the same chat again only updates its title.
import { z } from "zod";
import { NotFoundError, InvalidInputError } from "../errors";
import { defineOperation } from "../operation";
import type { ServiceContext } from "../context";
import { resolveItemId } from "../items/resolve-id";
import { MAX_CHATS_PER_ITEM, type ItemChatRecord } from "../items/chats";

/** An app's name and its chat ids: plain tokens, safe to put in a link. */
const token = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/,
    "letters, digits, dot, underscore, tilde and hyphen",
  );

const inputSchema = z
  .object({
    action: z.enum(["link", "unlink"]).default("link"),
    itemId: z.string().min(1),
    app: token,
    machine: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[^\p{Cc}]*$/u, "no control characters"),
    chatId: token,
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export type ChatLinkInput = z.infer<typeof inputSchema>;

export interface ChatLinkOutput {
  readonly itemId: string;
  readonly action: "link" | "unlink";
  /** False when there was nothing to do: unlinking a chat that is not linked. */
  readonly changed: boolean;
  readonly chat: ItemChatRecord;
}

export const chatLink = defineOperation({
  name: "chat_link",
  kind: "write",
  summary:
    "Records that a chat in a desktop app belongs to an item (itemId, app, machine, chatId, optional title), so the item's page lists it. action is link (the default) or unlink. Linking the same chat again updates its title.",
  input: inputSchema,
  async handler(ctx: ServiceContext, input: ChatLinkInput): Promise<ChatLinkOutput> {
    const itemId = await resolveItemId(ctx.db, input.itemId, "itemId");
    // Locked so two links at once cannot both pass the limit below.
    const items = await ctx.db.$queryRawUnsafe<{ id: string }[]>(
      `SELECT "id" FROM "Item" WHERE "id" = $1 FOR UPDATE`,
      itemId,
    );
    if (items.length === 0) {
      throw new NotFoundError(`No item has the id ${input.itemId}.`, { fields: ["itemId"] });
    }

    const key = [itemId, input.app, input.machine, input.chatId] as const;
    const where = `"itemId" = $1 AND "app" = $2 AND "machine" = $3 AND "chatId" = $4`;
    const chat = {
      app: input.app,
      machine: input.machine,
      chatId: input.chatId,
      title: input.title ?? null,
    };

    if (input.action === "unlink") {
      const removed = await ctx.db.$executeRawUnsafe(
        `DELETE FROM "ItemChat" WHERE ${where}`,
        ...key,
      );
      return { itemId, action: "unlink", changed: removed > 0, chat };
    }

    const existing = await ctx.db.$queryRawUnsafe<{ title: string | null }[]>(
      `SELECT "title" FROM "ItemChat" WHERE ${where}`,
      ...key,
    );
    if (existing.length === 0) {
      const counted = await ctx.db.$queryRawUnsafe<{ count: number }[]>(
        `SELECT COUNT(*)::int AS "count" FROM "ItemChat" WHERE "itemId" = $1`,
        itemId,
      );
      if ((counted[0]?.count ?? 0) >= MAX_CHATS_PER_ITEM) {
        throw new InvalidInputError(
          `This item already has ${MAX_CHATS_PER_ITEM} chats, which is the most it can hold. Unlink one first.`,
          { fields: ["chatId"] },
        );
      }
    }

    // A title left out keeps the one already stored.
    const title = input.title ?? existing[0]?.title ?? null;
    await ctx.db.$executeRawUnsafe(
      `INSERT INTO "ItemChat" ("itemId", "app", "machine", "chatId", "title")
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ("itemId", "app", "machine", "chatId")
       DO UPDATE SET "title" = EXCLUDED."title", "updatedAt" = CURRENT_TIMESTAMP`,
      ...key,
      title,
    );
    return { itemId, action: "link", changed: true, chat: { ...chat, title } };
  },
});

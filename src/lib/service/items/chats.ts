// The chats linked to an item (`chat_link`), as the item's detail reads them.
import type { TransactionHandle } from "../context";

/** A link is refused past this, so the read below is always whole. */
export const MAX_CHATS_PER_ITEM = 50;

export interface ItemChatRecord {
  readonly app: string;
  readonly machine: string;
  readonly chatId: string;
  readonly title: string | null;
}

export async function readItemChats(
  db: TransactionHandle,
  itemId: string,
): Promise<ItemChatRecord[]> {
  return db.$queryRawUnsafe<ItemChatRecord[]>(
    `SELECT "app", "machine", "chatId", "title" FROM "ItemChat"
      WHERE "itemId" = $1
      ORDER BY "createdAt" DESC, "chatId"
      LIMIT ${MAX_CHATS_PER_ITEM}`,
    itemId,
  );
}

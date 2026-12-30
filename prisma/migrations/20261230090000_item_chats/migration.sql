-- Item chats: which chats in a framing app belong to an item (docs/embedding.md).
--
-- Purely additive: one new table, no existing table, column or row touched.
-- `DROP TABLE "ItemChat";` is a complete reversal.

CREATE TABLE "ItemChat" (
    "itemId" TEXT NOT NULL,
    "app" TEXT NOT NULL,
    "machine" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "title" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemChat_pkey" PRIMARY KEY ("itemId","app","machine","chatId")
);

-- AddForeignKey
ALTER TABLE "ItemChat" ADD CONSTRAINT "ItemChat_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

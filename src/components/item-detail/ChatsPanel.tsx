// The chats linked to an item (`chat_link`), and, when a framing app has said
// hello, the ways into that app (docs/embedding.md). In an ordinary tab an item
// with no chats renders nothing at all.
//
// Hook-free, like the rest of this view, so it is testable as a function.
import type { DetailChat } from "@/lib/item-detail/types";
import {
  appChatLink,
  appItemLink,
  appNewChatLink,
  type ChatRef,
  type HostHello,
} from "@/lib/embed/protocol";
import styles from "./ItemDetail.module.css";

export interface ChatsPanelProps {
  readonly itemId: string;
  readonly chats: readonly DetailChat[];
  /** The app that said hello, or `null` in an ordinary tab. */
  readonly host?: HostHello["host"] | null;
  readonly onAsk?: (itemId: string, chat: ChatRef | "new") => void;
}

export function ChatsPanel({ itemId, chats, host = null, onAsk }: ChatsPanelProps) {
  if (chats.length === 0 && host === null) return null;

  const itemLink = host === null ? null : appItemLink(host.scheme, itemId);
  const newLink = host === null ? null : appNewChatLink(host.scheme, itemId);

  return (
    <section className={styles.chats} aria-label="Chats">
      {chats.length > 0 && (
        <ul className={styles.chatList}>
          {chats.map((chat) => {
            const link = host === null ? null : appChatLink(host.scheme, itemId, chat.chatId);
            const name = chat.title ?? chat.chatId;
            return (
              <li key={`${chat.app}/${chat.machine}/${chat.chatId}`} data-chat={chat.chatId}>
                <span>{name}</span>
                <span className={styles.chatWhere}>
                  {chat.app} on {chat.machine}
                </span>
                {link !== null && <a href={link}>Open in {host?.label}</a>}
                {host !== null && onAsk && (
                  <button
                    type="button"
                    className={styles.chatAsk}
                    aria-label={`Ask in ${name}`}
                    onClick={() =>
                      onAsk(itemId, { app: chat.app, machine: chat.machine, chatId: chat.chatId })
                    }
                  >
                    Ask here
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {host !== null && (
        <p className={styles.chatActions}>
          {onAsk && (
            <button type="button" className={styles.chatAsk} onClick={() => onAsk(itemId, "new")}>
              Ask in a new chat
            </button>
          )}
          {itemLink !== null && <a href={itemLink}>Open item in {host.label}</a>}
          {newLink !== null && <a href={newLink}>New chat in {host.label}</a>}
        </p>
      )}
    </section>
  );
}

// Who the board listens to, and who it posts to (docs/embedding.md).
//
// Two rules live here and nowhere else:
//
//   - a message is read only when it comes from the parent window AND from a
//     listed origin;
//   - nothing is ever posted to "*". `ready` goes to each listed origin by
//     name, so the browser delivers it only to a parent that really is one of
//     them, and everything after it goes to the one origin that said hello.
//
// The windows are passed in, so the rules are testable without a browser.
import {
  EMBED_PROTOCOL,
  EMBED_VERSION,
  parseHostMessage,
  type BoardMessage,
  type HostMessage,
} from "./protocol";

export interface ParentWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface IncomingMessage {
  readonly source: unknown;
  readonly origin: string;
  readonly data: unknown;
}

export interface EmbedBridge {
  /** Offers `ready` to every listed origin. */
  announce(ready: Extract<BoardMessage, { type: "ready" }>): void;
  /** The accepted message, or `null` for anything refused. */
  receive(event: IncomingMessage): HostMessage | null;
  /** Posts to the app that said hello; does nothing before one has. */
  send(message: Exclude<BoardMessage, { type: "ready" }>): void;
}

export function createEmbedBridge(options: {
  readonly parent: ParentWindow;
  readonly allowed: readonly string[];
}): EmbedBridge {
  const { parent, allowed } = options;
  let peer: string | null = null;

  const post = (message: BoardMessage, origin: string): void => {
    parent.postMessage({ protocol: EMBED_PROTOCOL, v: EMBED_VERSION, ...message }, origin);
  };

  return {
    announce(ready) {
      for (const origin of allowed) post(ready, origin);
    },
    receive(event) {
      if (event.source !== parent) return null;
      if (!allowed.includes(event.origin)) return null;
      const message = parseHostMessage(event.data);
      if (message === null) return null;
      if (message.type === "hello") peer = event.origin;
      else if (event.origin !== peer) return null;
      return message;
    },
    send(message) {
      if (peer !== null) post(message, peer);
    },
  };
}

// The messages the board and an app framing it exchange, and what each may
// carry. The contract is docs/embedding.md; this module is its refusals.
//
// Pure, and in the browser bundle: no environment and no DOM.
import { z } from "zod";

export const EMBED_PROTOCOL = "board-embed";
export const EMBED_VERSION = 1;
export const EMBED_APP = "agent-standup";

export const EMBED_CAPABILITIES = [
  "navigate",
  "invalidate",
  "theme",
  "profile",
  "hostShortcut",
  "openExternal",
  "ask",
] as const;

// ── Schemes ──────────────────────────────────────────────────────────────

const SCHEME = /^[a-z][a-z0-9+.-]{0,31}$/;

/** Schemes a link must never be built with: they leave for the web, or run or read something. */
const REFUSED_SCHEMES: ReadonlySet<string> = new Set([
  "about",
  "blob",
  "data",
  "file",
  "http",
  "https",
  "javascript",
  "vbscript",
]);

export function isAppScheme(scheme: string): boolean {
  return SCHEME.test(scheme) && !REFUSED_SCHEMES.has(scheme);
}

// ── Links into the app ───────────────────────────────────────────────────

export function appItemLink(scheme: string, itemId: string): string | null {
  if (!isAppScheme(scheme)) return null;
  return `${scheme}://board/items/${encodeURIComponent(itemId)}`;
}

export function appChatLink(scheme: string, itemId: string, chatId: string): string | null {
  const item = appItemLink(scheme, itemId);
  return item === null ? null : `${item}/chats/${encodeURIComponent(chatId)}`;
}

export function appNewChatLink(scheme: string, itemId: string): string | null {
  const item = appItemLink(scheme, itemId);
  return item === null ? null : `${item}/new`;
}

// ── Where the app may send the board ─────────────────────────────────────

const PAGES: readonly string[] = [
  "/",
  "/activity",
  "/board",
  "/budget",
  "/cost",
  "/fleet",
  "/needs-you",
  "/projects",
  "/settings",
];

const RECORD_PAGE = /^\/(?:items|projects)\/[A-Za-z0-9_-]{1,64}$/;

/** The closed list `navigate` is checked against. No query, no fragment, no other origin. */
export function isNavigablePath(path: string): boolean {
  return PAGES.includes(path) || RECORD_PAGE.test(path);
}

/** The item a path shows, if it is an item's page. */
export function itemIdFromPath(path: string): string | undefined {
  return /^\/items\/([A-Za-z0-9_-]{1,64})$/.exec(path)?.[1];
}

// ── App to board ─────────────────────────────────────────────────────────

const envelope = { protocol: z.literal(EMBED_PROTOCOL), v: z.literal(EMBED_VERSION) };

const shortcutSchema = z
  .object({
    key: z.string().min(1).max(32),
    meta: z.boolean().default(false),
    ctrl: z.boolean().default(false),
    shift: z.boolean().default(false),
    alt: z.boolean().default(false),
  })
  .strict();

const hostMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...envelope,
      type: z.literal("hello"),
      host: z
        .object({
          label: z.string().trim().min(1).max(40),
          scheme: z.string().refine(isAppScheme),
        })
        .strict(),
      theme: z.enum(["dark", "light"]).nullable(),
      profileId: z.string().min(1).max(64).nullable(),
      reservedShortcuts: z.array(shortcutSchema).max(64).optional(),
    })
    .strict(),
  z
    .object({
      ...envelope,
      type: z.literal("navigate"),
      path: z.string().refine(isNavigablePath),
    })
    .strict(),
  z.object({ ...envelope, type: z.literal("active"), visible: z.boolean() }).strict(),
  z.object({ ...envelope, type: z.literal("invalidate") }).strict(),
]);

export type HostMessage = z.infer<typeof hostMessageSchema>;
export type HostHello = Extract<HostMessage, { type: "hello" }>;
export type Shortcut = z.infer<typeof shortcutSchema>;

/** The message, or `null`. Anything wrong anywhere in it drops all of it. */
export function parseHostMessage(data: unknown): HostMessage | null {
  const parsed = hostMessageSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

// ── Board to app ─────────────────────────────────────────────────────────

export interface ChatRef {
  readonly app: string;
  readonly machine: string;
  readonly chatId: string;
}

export type BoardMessage =
  | {
      readonly type: "ready";
      readonly app: typeof EMBED_APP;
      readonly path: string;
      readonly capabilities: readonly string[];
    }
  | {
      readonly type: "navigated";
      readonly path: string;
      readonly title: string;
      readonly itemId?: string;
    }
  | { readonly type: "openExternal"; readonly url: string }
  | ({ readonly type: "hostShortcut" } & Shortcut)
  | { readonly type: "ask"; readonly itemId: string; readonly chat?: ChatRef | "new" };

/** The URL as `openExternal` may carry it: absolute http or https, and nothing else. */
export function externalUrl(href: string, base: string): string | null {
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
}

export interface KeyPress {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

/**
 * The key press as `hostShortcut` sends it, when the app reserved it.
 * A key with no command modifier is left alone while the reader is typing.
 */
export function reservedShortcut(
  press: KeyPress,
  reserved: readonly Shortcut[],
  typing: boolean,
): Shortcut | null {
  if (typing && !press.metaKey && !press.ctrlKey && !press.altKey) return null;
  const match = reserved.find(
    (entry) =>
      entry.key.toLowerCase() === press.key.toLowerCase() &&
      entry.meta === press.metaKey &&
      entry.ctrl === press.ctrlKey &&
      entry.shift === press.shiftKey &&
      entry.alt === press.altKey,
  );
  return match === undefined
    ? null
    : {
        key: press.key,
        meta: press.metaKey,
        ctrl: press.ctrlKey,
        shift: press.shiftKey,
        alt: press.altKey,
      };
}

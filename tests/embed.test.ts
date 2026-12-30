// @vitest-environment jsdom
//
// The board inside an app's side panel (docs/embedding.md). What matters is
// what is refused: who may frame the board, whose messages are read, where the
// board posts, and which paths and schemes an app may name.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmbedBridge } from "@/lib/embed/bridge";
import { EMBED_CLASS, embedBootScript } from "@/lib/embed/boot";
import { APP_ORIGINS_ENV_VAR, parseAllowedOrigins } from "@/lib/embed/origins";
import {
  appChatLink,
  appItemLink,
  appNewChatLink,
  externalUrl,
  isAppScheme,
  isNavigablePath,
  parseHostMessage,
  reservedShortcut,
} from "@/lib/embed/protocol";
import { proxy } from "@/proxy";
import { GET as getConfig } from "@/app/embed/config/route";
import { ChatsPanel } from "@/components/item-detail/ChatsPanel";
import { EmbedProvider, useEmbed } from "@/components/embed/EmbedProvider";
import { ProfileContext } from "@/lib/profile/ProfileProvider";
import type { ProfileContextValue } from "@/lib/profile/state";

const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/items/item-a",
}));

const APP = "http://app.localhost";
const envelope = { protocol: "board-embed", v: 1 };
const hello = {
  ...envelope,
  type: "hello",
  host: { label: "Desk", scheme: "desk" },
  theme: null,
  profileId: null,
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("who may frame the board", () => {
  it("lists only plain origins, and nobody by default", () => {
    expect(parseAllowedOrigins(undefined)).toEqual({ origins: [], refused: 0 });
    expect(
      parseAllowedOrigins(" HTTP://App.localhost:80 , app://localhost,https://one.example:8443"),
    ).toEqual({
      origins: [APP, "app://localhost", "https://one.example:8443"],
      refused: 0,
    });
    const bad = [
      "*",
      "null",
      "https://*.example",
      "https://one.example/",
      "https://one.example/path",
      "https://user@one.example",
      "https://one.example; script-src *",
      "https://one.example https://two.example",
      "https:",
      "file://host",
      "data://x",
      "javascript://x",
    ];
    for (const entry of bad) {
      expect(parseAllowedOrigins(entry), entry).toEqual({ origins: [], refused: 1 });
    }
  });

  it.each([
    ["", "frame-ancestors 'self'", []],
    [
      `${APP},app://localhost,*`,
      `frame-ancestors 'self' ${APP} app://localhost`,
      [APP, "app://localhost"],
    ],
  ])("sends the header for the list %j", async (value, header, origins) => {
    vi.stubEnv(APP_ORIGINS_ENV_VAR, value);
    expect(proxy().headers.get("Content-Security-Policy")).toBe(header);
    expect(await (await getConfig()).json()).toEqual({ origins });
  });
});

describe("the message bridge", () => {
  const setup = (allowed: string[] = [APP, "app://localhost"]) => {
    const parent = { postMessage: vi.fn() };
    return { parent, bridge: createEmbedBridge({ parent, allowed }) };
  };
  const ready = {
    type: "ready",
    app: "agent-standup",
    path: "/board",
    capabilities: [],
  } as const;
  const navigated = { type: "navigated", path: "/board", title: "Board" } as const;

  it("reads a message only from the parent window and a listed origin", () => {
    const { parent, bridge } = setup();
    expect(bridge.receive({ source: {}, origin: APP, data: hello })).toBeNull();
    expect(
      bridge.receive({ source: parent, origin: "https://elsewhere.example", data: hello }),
    ).toBeNull();
    expect(bridge.receive({ source: parent, origin: "null", data: hello })).toBeNull();
    bridge.send(navigated);
    expect(parent.postMessage).not.toHaveBeenCalled();
    expect(bridge.receive({ source: parent, origin: APP, data: hello })?.type).toBe("hello");
  });

  it("never posts to '*': ready goes to each listed origin, the rest to whoever said hello", () => {
    const { parent, bridge } = setup();
    bridge.announce(ready);
    expect(parent.postMessage.mock.calls.map((call) => call[1])).toEqual([APP, "app://localhost"]);

    parent.postMessage.mockClear();
    const visible = { ...envelope, type: "active", visible: true };
    // Nothing but hello is read before hello, or from a second origin after it.
    expect(bridge.receive({ source: parent, origin: APP, data: visible })).toBeNull();
    bridge.receive({ source: parent, origin: "app://localhost", data: hello });
    expect(bridge.receive({ source: parent, origin: APP, data: visible })).toBeNull();
    bridge.send(navigated);
    expect(parent.postMessage.mock.calls).toEqual([
      [{ ...envelope, ...navigated }, "app://localhost"],
    ]);
  });

  it("posts nothing at all when no origin is listed", () => {
    const { parent, bridge } = setup([]);
    bridge.announce(ready);
    expect(bridge.receive({ source: parent, origin: APP, data: hello })).toBeNull();
    bridge.send(navigated);
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it("drops a malformed message whole", () => {
    const bad: unknown[] = [
      null,
      "hello",
      { ...hello, protocol: "other" },
      { ...hello, v: 2 },
      { ...hello, extra: 1 },
      { ...hello, theme: "blue" },
      { ...hello, profileId: undefined },
      { ...hello, host: { label: "Desk" } },
      { ...hello, host: { label: "Desk", scheme: "javascript" } },
      { ...hello, reservedShortcuts: [{ key: "k", meta: "yes" }] },
      { ...envelope, type: "active", visible: "no" },
      { ...envelope, type: "invalidate", path: "/board" },
      { ...envelope, type: "navigate", path: "https://elsewhere.example/board" },
      { ...envelope, type: "eval" },
    ];
    for (const data of bad) expect(parseHostMessage(data), JSON.stringify(data)).toBeNull();
    expect(parseHostMessage(hello)).not.toBeNull();
    expect(parseHostMessage({ ...envelope, type: "invalidate" })).not.toBeNull();
  });
});

describe("what an app may name", () => {
  it("navigates only to the listed pages", () => {
    for (const path of ["/", "/board", "/needs-you", "/items/item-a", "/projects/0f8e3a52"]) {
      expect(isNavigablePath(path), path).toBe(true);
    }
    const refused = [
      "",
      "board",
      "//elsewhere.example",
      "https://elsewhere.example",
      "/api/items",
      "/admin/people",
      "/board?area=web",
      "/board#x",
      "/board/",
      "/items",
      "/items/a/b",
      "/items/..",
      "/items/%2e%2e",
    ];
    for (const path of refused) expect(isNavigablePath(path), path).toBe(false);
  });

  it("builds links only for a plain app scheme", () => {
    expect(appItemLink("desk", "a")).toBe("desk://board/items/a");
    expect(appChatLink("desk", "a", "c 1")).toBe("desk://board/items/a/chats/c%201");
    expect(appNewChatLink("my.app+x-1", "a")).toBe("my.app+x-1://board/items/a/new");
    const refused = ["http", "https", "javascript", "data", "file", "vbscript", "blob", "about"];
    for (const scheme of [...refused, "", "Desk", "1desk", "de sk", "desk:", "desk://x"]) {
      expect(isAppScheme(scheme), scheme).toBe(false);
      expect(appItemLink(scheme, "a")).toBeNull();
    }
  });

  it("opens only http and https outside", () => {
    expect(externalUrl("https://one.example/x", APP)).toBe("https://one.example/x");
    expect(externalUrl("/board", APP)).toBe(`${APP}/board`);
    for (const href of ["javascript:alert(1)", "data:text/html,x", "file:///x", "desk://board"]) {
      expect(externalUrl(href, APP), href).toBeNull();
    }
  });

  it("forwards a reserved key, but not a bare one typed into a field", () => {
    const press = { key: "K", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
    const reserved = [
      { key: "k", meta: false, ctrl: true, shift: false, alt: false },
      { key: "j", meta: false, ctrl: false, shift: false, alt: false },
    ];
    expect(reservedShortcut(press, reserved, true)).toMatchObject({ key: "K", ctrl: true });
    expect(reservedShortcut({ ...press, shiftKey: true }, reserved, false)).toBeNull();
    const bare = { ...press, key: "j", ctrlKey: false };
    expect(reservedShortcut(bare, reserved, false)).not.toBeNull();
    expect(reservedShortcut(bare, reserved, true)).toBeNull();
  });
});

describe("the page in a frame", () => {
  const framed = (yes: boolean) =>
    vi.spyOn(window, "parent", "get").mockReturnValue(yes ? ({} as Window) : window);
  const boot = () => new Function(embedBootScript())();

  it("is embedded only when framed with the flag, and stays so without it", () => {
    const root = document.documentElement;
    window.history.replaceState(null, "", "/board?embed=1");
    const tab = framed(false);
    boot();
    expect(root.classList.contains(EMBED_CLASS)).toBe(false);
    tab.mockRestore();

    const frame = framed(true);
    boot();
    expect(root.classList.contains(EMBED_CLASS)).toBe(true);
    root.classList.remove(EMBED_CLASS);
    window.history.replaceState(null, "", "/projects");
    boot();
    expect(root.classList.contains(EMBED_CLASS)).toBe(true);
    frame.mockRestore();
    root.classList.remove(EMBED_CLASS);
    window.sessionStorage.clear();
  });

  it("answers the app through the whole provider: ready, hello, navigate, ask", async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const parent = { postMessage: vi.fn() };
    const frame = vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ origins: [APP] }))),
    );
    const profile = { people: [], choose: vi.fn() } as unknown as ProfileContextValue;
    let embed: ReturnType<typeof useEmbed> | undefined;
    function Probe() {
      embed = useEmbed();
      return createElement("main", null, createElement("h1", null, "A title"));
    }
    const container = document.body.appendChild(document.createElement("div"));
    let root!: Root;
    await act(async () => {
      root = createRoot(container);
      root.render(
        createElement(
          ProfileContext.Provider,
          { value: profile },
          createElement(EmbedProvider, null, createElement(Probe)),
        ),
      );
    });
    const receive = (data: unknown, origin = APP) =>
      act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", { data, origin, source: parent as unknown as Window }),
        );
      });
    const posted = () => parent.postMessage.mock.calls.map((call) => call[0].type);

    expect(posted()).toEqual(["ready"]);
    await receive(hello, "https://elsewhere.example");
    expect(embed?.host).toBeNull();
    await receive(hello);
    expect(embed?.host).toEqual(hello.host);
    expect(parent.postMessage.mock.calls.at(-1)).toEqual([
      { ...envelope, type: "navigated", path: "/items/item-a", title: "A title", itemId: "item-a" },
      APP,
    ]);

    await receive({ ...envelope, type: "navigate", path: "/board" });
    expect(router.push).toHaveBeenCalledWith("/board");
    await receive({ ...envelope, type: "active", visible: false });
    await receive({ ...envelope, type: "invalidate" });
    expect(embed?.refreshKey).toBe(0);
    await receive({ ...envelope, type: "active", visible: true });
    expect(embed?.refreshKey).toBe(1);

    const link = container.appendChild(document.createElement("a"));
    link.href = "https://one.example/pr/1";
    link.click();
    act(() => embed?.ask("item-a", "new"));
    expect(posted().slice(-2)).toEqual(["openExternal", "ask"]);
    expect(parent.postMessage.mock.calls.every((call) => call[1] === APP)).toBe(true);

    act(() => root.unmount());
    frame.mockRestore();
    container.remove();
  });
});

describe("an item's chats on its page", () => {
  const chats = [{ app: "desktop-app", machine: "laptop", chatId: "chat-1", title: "Plan it" }];

  it("renders nothing in an ordinary tab with no chats, and no app links with some", () => {
    expect(renderToStaticMarkup(createElement(ChatsPanel, { itemId: "a", chats: [] }))).toBe("");
    const html = renderToStaticMarkup(createElement(ChatsPanel, { itemId: "a", chats }));
    expect(html).toContain("Plan it");
    expect(html).not.toContain("href=");
    expect(html).not.toContain("<button");
  });

  it("links into the app that said hello", () => {
    const host = { label: "Desk", scheme: "desk" };
    const html = renderToStaticMarkup(
      createElement(ChatsPanel, { itemId: "a", chats, host, onAsk: () => {} }),
    );
    expect(html).toContain('href="desk://board/items/a"');
    expect(html).toContain('href="desk://board/items/a/chats/chat-1"');
    expect(html).toContain('href="desk://board/items/a/new"');
    expect(html).toContain("Ask in a new chat");
  });
});

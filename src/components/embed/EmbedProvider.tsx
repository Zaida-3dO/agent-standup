"use client";

// The board's side of the message bridge, wired to the page
// (docs/embedding.md). Inert unless the page is framed and the deployment
// lists at least one app origin. Who is listened to and posted to is
// `@/lib/embed/bridge`; what a message may hold is `@/lib/embed/protocol`.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { useProfile } from "@/lib/profile/ProfileProvider";
import { createEmbedBridge, type EmbedBridge } from "@/lib/embed/bridge";
import {
  EMBED_APP,
  EMBED_CAPABILITIES,
  externalUrl,
  itemIdFromPath,
  reservedShortcut,
  type ChatRef,
  type HostHello,
} from "@/lib/embed/protocol";
import { crumbsFor } from "@/lib/nav/breadcrumb";

export interface EmbedValue {
  /** The app that said hello, or `null` in an ordinary tab. */
  readonly host: HostHello["host"] | null;
  /** Moves when the app asked for fresh data. */
  readonly refreshKey: number;
  readonly ask: (itemId: string, chat: ChatRef | "new") => void;
}

const EmbedContext = createContext<EmbedValue>({ host: null, refreshKey: 0, ask: () => {} });

export function useEmbed(): EmbedValue {
  return useContext(EmbedContext);
}

function isTyping(target: unknown): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.matches("input, textarea, select");
}

export function EmbedProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { people, choose } = useProfile();

  const [bridge, setBridge] = useState<EmbedBridge | null>(null);
  const [hello, setHello] = useState<HostHello | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const visible = useRef(true);
  const stale = useRef(false);
  const appliedProfile = useRef<string | null>(null);

  // Refreshing remounts the page, so it waits while the panel is hidden or
  // the reader is in a field, where it would throw their typing away.
  const refreshIfAble = useCallback(() => {
    if (!stale.current || !visible.current || isTyping(document.activeElement)) return;
    stale.current = false;
    setRefreshKey((key) => key + 1);
  }, []);

  useEffect(() => {
    if (window.parent === window) return;
    let cancelled = false;
    fetch("/embed/config")
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { origins?: readonly string[] } | null) => {
        const allowed = body?.origins ?? [];
        if (cancelled || allowed.length === 0) return;
        setBridge(createEmbedBridge({ parent: window.parent, allowed }));
      })
      // No list means no bridge, which is the safe answer.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (bridge === null) return;
    const onMessage = (event: MessageEvent) => {
      const message = bridge.receive(event);
      if (message === null) return;
      if (message.type === "hello") {
        setHello(message);
      } else if (message.type === "navigate") {
        router.push(message.path);
      } else if (message.type === "active") {
        visible.current = message.visible;
        refreshIfAble();
      } else {
        stale.current = true;
        refreshIfAble();
      }
    };
    // After the blur has settled, so focus moving between two fields holds it.
    const onFocusOut = () => window.setTimeout(refreshIfAble, 0);

    window.addEventListener("message", onMessage);
    document.addEventListener("focusout", onFocusOut);
    bridge.announce({
      type: "ready",
      app: EMBED_APP,
      path: window.location.pathname,
      capabilities: EMBED_CAPABILITIES,
    });
    return () => {
      window.removeEventListener("message", onMessage);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, [bridge, router, refreshIfAble]);

  const theme = hello?.theme ?? null;
  useEffect(() => {
    if (theme === null) return;
    const root = document.documentElement;
    root.classList.remove("dark", "light");
    root.classList.add(theme);
  }, [theme]);

  // Once per id the app names, so the reader can still switch afterwards.
  const profileId = hello?.profileId ?? null;
  useEffect(() => {
    if (profileId === null || appliedProfile.current === profileId) return;
    const person = people?.find((candidate) => candidate.id === profileId);
    if (person === undefined) return;
    appliedProfile.current = profileId;
    choose(person);
  }, [profileId, people, choose]);

  // Keys the app reserved, and links that leave the board, go to the app.
  useEffect(() => {
    if (bridge === null || hello === null) return;
    const reserved = hello.reservedShortcuts ?? [];

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const shortcut = reservedShortcut(event, reserved, isTyping(event.target));
      if (shortcut === null) return;
      event.preventDefault();
      event.stopPropagation();
      bridge.send({ type: "hostShortcut", ...shortcut });
    };
    const onClick = (event: MouseEvent) => {
      if (event.button > 1 || !(event.target instanceof Element)) return;
      const href = event.target.closest("a[href]")?.getAttribute("href");
      if (href === null || href === undefined) return;
      const url = externalUrl(href, window.location.href);
      if (url === null || new URL(url).origin === window.location.origin) return;
      event.preventDefault();
      bridge.send({ type: "openExternal", url });
    };

    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("auxclick", onClick, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("auxclick", onClick, true);
    };
  }, [bridge, hello]);

  // `navigated`: on every new path, and again when the page's heading arrives.
  useEffect(() => {
    if (bridge === null || hello === null || pathname === null) return;
    let sent: string | null = null;
    const report = () => {
      const heading = document.querySelector("main h1")?.textContent?.trim();
      if (sent !== null && !heading) return;
      const title = (heading || crumbsFor(pathname).at(-1)?.label || document.title).slice(0, 300);
      if (title === sent) return;
      sent = title;
      const itemId = itemIdFromPath(pathname);
      bridge.send({
        type: "navigated",
        path: pathname,
        title,
        ...(itemId === undefined ? {} : { itemId }),
      });
    };
    report();
    const observer = new MutationObserver(report);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [bridge, hello, pathname]);

  const ask = useCallback(
    (itemId: string, chat: ChatRef | "new") => bridge?.send({ type: "ask", itemId, chat }),
    [bridge],
  );

  return (
    <EmbedContext.Provider value={{ host: hello?.host ?? null, refreshKey, ask }}>
      {children}
    </EmbedContext.Provider>
  );
}

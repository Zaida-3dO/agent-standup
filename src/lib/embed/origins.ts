// Which app origins may frame the board and talk to it (docs/embedding.md).
//
// A security boundary, so it is deployment configuration and nothing else:
// an environment variable that no API, tool or command can change, empty by
// default. It is read in two places that must agree — the frame-ancestors
// header (`src/proxy.ts`) and the message bridge (`./bridge.ts`, which gets
// the list from `/embed/config`) — so both go through this parser.

export const APP_ORIGINS_ENV_VAR = "STANDUP_APP_ORIGINS";

/** `scheme://host[:port]`, nothing after it: no path, wildcard, user or whitespace. */
const ORIGIN = /^([a-z][a-z0-9+.-]*):\/\/(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d{1,5})?$/;

/** Schemes whose documents have no origin of their own to name. */
const REFUSED_ORIGIN_SCHEMES: ReadonlySet<string> = new Set([
  "about",
  "blob",
  "data",
  "file",
  "javascript",
]);

export interface AllowedOrigins {
  readonly origins: readonly string[];
  /** Entries that were not a plain origin, and were left out. */
  readonly refused: number;
}

/** One entry as a browser would spell it in `event.origin`, or `null` when it is not an origin. */
function normaliseOrigin(entry: string): string | null {
  const lower = entry.toLowerCase();
  const match = ORIGIN.exec(lower);
  if (match === null) return null;
  const scheme = match[1]!;
  if (REFUSED_ORIGIN_SCHEMES.has(scheme)) return null;
  if (scheme !== "http" && scheme !== "https") return lower;
  // Drops a default port, which a browser never writes.
  try {
    return new URL(lower).origin;
  } catch {
    return null;
  }
}

/**
 * The comma-separated list, with everything that is not a plain origin left
 * out rather than guessed at: a typo admits nobody.
 */
export function parseAllowedOrigins(value: string | undefined): AllowedOrigins {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  const origins: string[] = [];
  let refused = 0;
  for (const entry of entries) {
    const origin = normaliseOrigin(entry);
    if (origin === null) refused += 1;
    else if (!origins.includes(origin)) origins.push(origin);
  }
  return { origins, refused };
}

/** The `Content-Security-Policy` every page sends: itself and the listed apps may frame it. */
export function frameAncestorsPolicy(origins: readonly string[]): string {
  return ["frame-ancestors 'self'", ...origins].join(" ");
}

// Removes secret values from command text before it is stored.
//
// A command line is recorded so that a reader can see what an agent ran. It
// is also where secrets end up: a token piped into a CLI, a connection
// string in front of `psql`, an `API_KEY=...` prefix. The record outlives
// the command by months, so the value is taken out and the name is kept.
//
// The hook applies this before the value is spooled or sent, which keeps it
// off the disk and off the wire. The ingest applies it again, because a hook
// installed on another machine can be an earlier build than the server.
//
// Three kinds of match, because each misses what the others find:
//   - a known token format, wherever it appears;
//   - a value in a place that names it as a secret (`PASSWORD=`, `Bearer`,
//     the password half of a URL, a pipe into a tool that takes one),
//     whatever it looks like;
//   - a long random-looking run, whatever surrounds it.
//
// When in doubt it hides: a hidden word costs a reader a little context, and
// a kept secret costs a rotation. What it cannot catch is a short password
// given as a bare argument to a tool it does not know.
//
// It runs on every tool call, so every pattern and lookahead is bounded, and
// nothing backtracks across the whole command.

/** What stands in for a value. */
export const HIDDEN = "***";

/**
 * Formats that are a credential wherever they appear.
 *
 * None starts with `\b`: a key in a URL path (`/bot<token>`) or after an
 * escaped newline (`\n<token>`) has a letter touching it.
 */
const TOKEN_FORMATS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /sk-(?:ant|proj|svcacct|admin|or)-[\w-]{12,}/g,
  /sk-[A-Za-z0-9]{32,}/g,
  /(?:sk|rk|pk)_(?:live|test)_\w{12,}/g,
  /whsec_[\w+/=]{16,}/g,
  /re_[A-Za-z0-9]{6,10}_[A-Za-z0-9]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_\w{20,}/g,
  /glpat-[\w-]{16,}/g,
  /npm_[A-Za-z0-9]{30,}/g,
  /npg_[A-Za-z0-9]{8,}/g,
  /vercel_blob_rw_\w{12,}/g,
  /vc[a-z]_[A-Za-z0-9]{20,}/g,
  /cf(?:ut|at|k)_[\w-]{20,}/g,
  /hf_[A-Za-z0-9]{20,}/g,
  /dckr_pat_[\w-]{16,}/g,
  /xox[a-z]-[\w-]{12,}/g,
  /AIza[\w-]{30,}/g,
  /ya29\.[\w-]{20,}/g,
  /GOCSPX-[\w-]{16,}/g,
  /(?:AKIA|ASIA)[A-Z0-9]{16}/g,
  /\d{8,10}:AA[\w-]{30,}/g,
  /eyJ[\w-]{10,}\.eyJ[\w-]{10,}(?:\.[\w-]{0,2000})?/g,
  // An app password as mail providers print it: four words of four letters,
  // and nothing else between the quotes.
  /(?<=["'])[a-z]{4}(?: [a-z]{4}){3}(?=\\?["'])/g,
];

// ── Reading a value ──────────────────────────────────────────────────────

interface Value {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  /** The quote it was written in, or `""`. */
  readonly quote: string;
}

/** The longest value looked at; a longer one is hidden up to here and again after. */
const MAX_VALUE = 4000;

const OPEN_QUOTE = /(\\{0,7})(["'`])/y;
const BARE = /(?:\\[^\s]|[^\s"'`;|&\\])+/y;

/** Where the quoted text starting at `from` ends: its closing quote, or the end of the line. */
function endOfQuoted(text: string, from: number, escapes: string, quote: string): number {
  const limit = Math.min(text.length, from + MAX_VALUE);
  if (escapes !== "") {
    // Quoted inside quoted text: it closes with the same escaped quote.
    for (let i = from; i < limit; i += 1) {
      if (text[i] === "\n") return i;
      if (text[i] === quote && text.slice(Math.max(from, i - escapes.length), i) === escapes) {
        return i - escapes.length;
      }
    }
    return limit;
  }
  for (let i = from; i < limit; i += 1) {
    if (text[i] === "\n" || text[i] === quote) return i;
    if (text[i] === "\\" && quote !== "'") i += 1;
  }
  return limit;
}

/** The shell word or quoted string at `at`. */
function readValue(text: string, at: number): Value | undefined {
  OPEN_QUOTE.lastIndex = at;
  const open = OPEN_QUOTE.exec(text);
  if (open !== null) {
    const start = OPEN_QUOTE.lastIndex;
    const end = endOfQuoted(text, start, open[1]!, open[2]!);
    return { start, end, text: text.slice(start, end), quote: open[2]! };
  }
  let end = at;
  for (;;) {
    BARE.lastIndex = end;
    if (BARE.exec(text) !== null) end = BARE.lastIndex;
    // `abc'def'`: a quote glued to the word carries on with it, unless it is
    // the one that closes the text the word sits in.
    const quote = text[end];
    if (end === at || (quote !== "'" && quote !== '"')) break;
    if (!/[A-Za-z0-9$]/.test(text[end + 1] ?? "")) break;
    const close = endOfQuoted(text, end + 1, "", quote);
    if (text[close] !== quote || end - at > MAX_VALUE) break;
    end = close + 1;
  }
  return end === at ? undefined : { start: at, end, text: text.slice(at, end), quote: "" };
}

/** Names of variables, placeholders and what is already hidden: they say which secret, not what it is. */
const REFERENCE =
  /^(?:\$(?:env:)?[A-Za-z_]\w*|\$\{\{?[^}:=]{0,80}\}{0,2}|\$\(.*|\$|%\w+%|<.*|\{+[\w .$-]*\}*|\[.*|(?:process|os|import)\.\w.*|\*+)["'`)\]},.:/\\]*$/;
const LITERAL =
  /^(?:true|false|null|undefined|none|nil|string|number|boolean|yes|no|\.{2,3}|[=:?!])[\])},.;]*$/i;

function isReference(value: Value): boolean {
  // Single quotes make a `$` an ordinary character.
  if (value.quote === "'" && value.text.startsWith("$")) return false;
  return REFERENCE.test(value.text) || LITERAL.test(value.text);
}

// ── Finding the places that name one ─────────────────────────────────────

/** Collects the parts to hide, in order, and writes the text without them. */
class Rewriter {
  private out = "";
  private kept = 0;
  constructor(readonly text: string) {}
  hide(start: number, end: number): void {
    if (start < this.kept || end <= start) return;
    this.out += this.text.slice(this.kept, start) + HIDDEN;
    this.kept = end;
  }
  done(): string {
    return this.kept === 0 ? this.text : this.out + this.text.slice(this.kept);
  }
}

/** Hides the value that follows every match of `before`, unless `keep` says otherwise. */
function hideAfter(
  text: string,
  before: RegExp,
  keep: (value: Value, match: RegExpExecArray) => boolean = isReference,
): string {
  if (!before.test(text)) return text;
  const rewriter = new Rewriter(text);
  before.lastIndex = 0;
  for (let match = before.exec(text); match !== null; match = before.exec(text)) {
    const at = before.lastIndex;
    const value = readValue(text, at);
    if (value !== undefined && !keep(value, match)) {
      rewriter.hide(value.start, value.end);
      before.lastIndex = value.end;
    } else {
      // Look again inside what was matched: `NEXTAUTH_SECRET` reads as `AUTH`
      // first, which is not a word of its own there, and then as `SECRET`.
      before.lastIndex = match.index + 1;
    }
  }
  before.lastIndex = 0;
  return rewriter.done();
}

/**
 * A secret's name, whatever follows it in the same word, and what separates
 * it from its value.
 */
const NAMED =
  /(token|secret|passw(?:or)?d|passphrase|credential|cookie|key|pass|pwd|pw|tok|auth|otp|sig|dsn)([\w-]{0,40})(["'`\\]{0,6})([ \t]{0,8}(?::=|=>|={1,3}|:)[ \t]{0,8}|[ \t]{1,8})/gi;

/** Short enough to sit inside other words, so they count only as a word of their own. */
const SHORT_NAME = /^(?:key|pass|pwd|pw|tok|auth|otp|sig|dsn|cookie)$/i;

/** Endings that make it the name of something about the secret, not the secret. */
const NOT_THE_VALUE =
  /(?:file|path|dir|name|names|env|var|stdin|type|count|limit|length|ttl|usage|budget|policy|manager)$/i;

/** A flag whose name ends where the match starts: `--api-`, `-`. */
const FLAG_BEFORE = /(?:^|[\s"'`(=\\])--?[\w-]*$/;

function keepNamed(value: Value, match: RegExpExecArray): boolean {
  const [, keyword, suffix, , separator] = match as unknown as string[];
  const text = match.input;
  const before = text.slice(Math.max(0, match.index - 41), match.index);

  if (NOT_THE_VALUE.test(suffix!)) return true;
  if (SHORT_NAME.test(keyword!)) {
    const last = before.slice(-1);
    const hump = /[a-z0-9]/.test(last) && /[A-Z]/.test(keyword![0]!);
    if (/[A-Za-z]/.test(last) && !hump) return true;
    if (/^[a-z]/i.test(suffix!) && !/[a-z][A-Z]/.test(keyword!.slice(-1) + suffix![0]!))
      return true;
    // `key` alone is any map's key. It names a secret as part of a longer
    // name (`SIGNING_KEY`) or as a query parameter (`?key=`).
    if (/^key$/i.test(keyword!) && !hump && !/[_?&-]$/.test(before)) return true;
    // `PWD` is the shell's own variable for the working directory.
    if (/^pwd$/i.test(keyword!) && /^(?:~|\/|\.|[A-Za-z]:|\$)/.test(value.text)) return true;
  }
  if (isReference(value)) return true;

  // `max_tokens: 4096` is a setting. A numeric password is still a password.
  const mayBeNumber = !/^(?:secret|passw|passphrase|pwd|pw|otp)/i.test(keyword!);
  if (mayBeNumber && /^\d{1,7}\W*$/.test(value.text)) return true;

  if (/^\s+$/.test(separator!)) {
    if (FLAG_BEFORE.test(before)) return value.text.startsWith("-");
    // Prose, or a tool's argument: "password required" against `KEY a1b2c3`.
    if (SHORT_NAME.test(keyword!) && !before.endsWith("_")) return true;
    if (value.text.length < 6 || /^[-./\\([{]/.test(value.text)) return true;
    return !(/\d/.test(value.text) && /[A-Za-z]/.test(value.text)) || /[/\\]/.test(value.text);
  }
  // `PASS: all green`, `tokens: input and output`, `credentials: { … }`.
  // A longer name (`X-Auth-Token:`) is a header or a setting, never prose.
  const prose =
    mayBeNumber &&
    !/[\w-]$/.test(before) &&
    value.text.length <= 14 &&
    value.quote === "" &&
    /^:[ \t]*$/.test(separator!.trim());
  return prose && /^(?:[A-Za-z]?[a-z]*[^\w\s]*|[({[].*)$/.test(value.text);
}

/** `${NAME:-default}`: the default is the value when the variable is unset. */
const DEFAULT_VALUE =
  /(\$\{\w{0,80}(?:token|secret|passw|pass|key|pwd|auth)\w{0,80}:?[-=+])([^}\n]{1,400})/gi;

/** `scheme://user:password@host` — the password only, which may itself hold `@` or `/`. */
const URL_PASSWORD =
  /(:\/\/[^\s:/@"'`]{0,200}:)([^\s"'`]{1,300}?)@(?=[^\s"'`@/:?#\\]{0,255}(?::\d{1,5})?(?:[/?#\s"'`,;)\\]|$))/g;

const AUTHORIZATION =
  /authorization["'`\\]{0,6}[ \t]{0,8}[=:,][ \t]{0,8}(?:["'`\\]{1,6}(?=\w))?(?:(?:bearer|basic|token|digest|apikey|bot)[ \t]{1,8})?/gi;
const BEARER = /\b(?:bearer|basic)[ \t]{1,8}(?=[\w.~+/=:-]{12})/gi;
const COOKIE_HEADER = /(\bcookie["'\\]{0,6}[ \t]{0,8}:[ \t]{0,8}["'\\]{0,6})([^"'`\n\\]{1,4000})/gi;

/** `-u user:password`. */
const USER_FLAG = /(?:^|[\s"'`])(?:-u|--user|--proxy-user)(?:[ \t]{1,8}|=)/g;

/** Tools whose `-p`, `-P` or `-a` takes a password, attached or after a space. */
const PASSWORD_FLAG =
  /\b(?:sshpass|login|mysql\w{0,12}|mariadb\w{0,12}|mongo\w{0,12}|7za?|unzip|zip)\b[^|;&\n]{0,200}?[ \t]-[pP][ \t]{0,8}|\bredis-cli\b[^|;&\n]{0,200}?[ \t]-a[ \t]{1,8}/g;
const SECURE_STRING = /ConvertTo-SecureString(?:[ \t]{1,8}-String)?[ \t]{1,8}/gi;

/** `secret set NAME --body value`. */
const STORED_BY_FLAG =
  /\b(?:secrets?|env)[ \t]{1,8}(?:set|put|add|create|update)\b[^|;&\n]{0,200}?[ \t](?:--body|--value|--secret-string|-b|-v)(?:[ \t]{1,8}|=)/gi;

/** A command that takes a secret on its standard input. */
const TAKES_SECRET =
  /secret|token|passw|credential|api[_-]?key|\benv[ \t]+(?:add|set|update)\b|\blogin\b/i;
const PRINTED = /\b(?:echo|printf|Write-Output)(?:[ \t]{1,8}-\w{1,8}){0,3}[ \t]{1,8}/g;
const SUBSHELL_PRINT =
  /(?:token|secret|passw(?:or)?d|pass|key|pwd|auth)\w{0,40}=["']?\$\((?:echo|printf)(?:[ \t]{1,8}-\w{1,8}){0,3}[ \t]{1,8}/gi;
const HERE_STRING = /<<<[ \t]{0,8}/g;

/** `echo value | tool secret set NAME`: the value comes before anything names it. */
function hidePrinted(text: string): string {
  const rewriter = new Rewriter(text);
  PRINTED.lastIndex = 0;
  for (let match = PRINTED.exec(text); match !== null; match = PRINTED.exec(text)) {
    const words: Value[] = [];
    let at = PRINTED.lastIndex;
    while (words.length < 20) {
      const word = readValue(text, at);
      if (word === undefined) break;
      words.push(word);
      at = word.end;
      while (/["'`\\]/.test(text[at] ?? "") && at - word.end < 8) at += 1;
      while (text[at] === " " || text[at] === "\t") at += 1;
    }
    if (text[at] !== "|") continue;
    const line = text.slice(at, at + 300).split("\n", 1)[0]!;
    // A search for the word is not a tool that stores one.
    if (!TAKES_SECRET.test(line) || /^\|[ \t]*(?:grep|rg|sed|awk|head|tail|jq|tee)\b/.test(line)) {
      continue;
    }
    for (const word of words) {
      if (!isReference(word) && !/^%[\w.-]{1,4}(?:\\n)?$/.test(word.text)) {
        rewriter.hide(word.start, word.end);
      }
    }
    PRINTED.lastIndex = Math.max(at, PRINTED.lastIndex);
  }
  return rewriter.done();
}

// ── Random-looking runs ──────────────────────────────────────────────────

const RUN = /[A-Za-z0-9+/_=-]{24,}/g;
const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;

/**
 * Whether a run reads as generated rather than written.
 *
 * Words, paths and identifiers stay in one letter case or in digits for many
 * characters at a time. A random string changes kind almost every other
 * character, so the share of changes tells the two apart without a list of
 * what is allowed.
 */
function looksRandom(run: string): boolean {
  // A path is judged by its parts, and base64 as a whole: its slashes are rare.
  const parts = run.split("/");
  if (parts.length > 1 && run.length / parts.length < 16) {
    return parts.some((part) => part.length >= 24 && looksRandom(part));
  }
  const rest = run.replace(UUID, "").replace(/(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g, "");
  if (rest.length < 24) return false;
  // Hex has too few letters for the measure below; padding repeats a few.
  if (/^[0-9a-f]{32,}$/i.test(rest)) return new Set(rest.toLowerCase()).size >= 8;
  let changes = 0;
  let counted = 0;
  let digits = 0;
  let last = "";
  for (const char of rest) {
    const kind = /[a-z]/.test(char) ? "a" : /[A-Z]/.test(char) ? "A" : /\d/.test(char) ? "0" : "";
    if (kind === "") {
      last = "";
      continue;
    }
    if (kind === "0") digits += 1;
    if (last !== "" && kind !== last) changes += 1;
    last = kind;
    counted += 1;
  }
  return counted >= 20 && digits >= 2 && digits < counted * 0.8 && changes / counted >= 0.3;
}

/** `text` with every secret value it recognises replaced by {@link HIDDEN}. */
export function hideSecrets(text: string): string {
  let out = text;
  for (const format of TOKEN_FORMATS) out = out.replace(format, HIDDEN);

  out = out.replace(URL_PASSWORD, (whole, before: string, value: string) =>
    // `host:8080/a@b` has a port there, not a password.
    /^\d{1,5}\//.test(value) || /^(?:\$[A-Z_][A-Z0-9_]*|\$\{\w+\}|\$\(.*\)|<.*>|\*+)$/.test(value)
      ? whole
      : `${before}${HIDDEN}@`,
  );
  out = out.replace(COOKIE_HEADER, (whole, before: string, value: string) =>
    /^\s*(?:\$|<|\*{3}\s*$)/.test(value) ? whole : `${before}${HIDDEN}`,
  );
  out = hideAfter(out, AUTHORIZATION);
  out = hideAfter(out, BEARER);
  out = out.replace(DEFAULT_VALUE, (_whole, before: string) => `${before}${HIDDEN}`);
  out = hideAfter(out, SUBSHELL_PRINT);
  out = hidePrinted(out);
  out = hideAfter(out, HERE_STRING, (value, match) => {
    const line = match.input.slice(Math.max(0, match.index - 300), match.index);
    return isReference(value) || !TAKES_SECRET.test(line.slice(line.lastIndexOf("\n") + 1));
  });
  out = hideAfter(out, STORED_BY_FLAG);
  out = hideAfter(out, SECURE_STRING);
  out = hideAfter(out, PASSWORD_FLAG, (value) => isReference(value) || value.text.startsWith("-"));
  out = hideAfter(out, NAMED, keepNamed);
  out = hideUserPasswords(out);

  return out.replace(RUN, (run, offset: number, whole: string) =>
    // A content digest is published on purpose, and names what was pulled.
    /sha(?:256|384|512)[:-]$/.test(whole.slice(Math.max(0, offset - 7), offset)) ||
    /^sha(?:256|384|512)-/.test(run) ||
    !looksRandom(run)
      ? run
      : HIDDEN,
  );
}

/** `-u user:password` keeps the user. */
function hideUserPasswords(text: string): string {
  const rewriter = new Rewriter(text);
  USER_FLAG.lastIndex = 0;
  for (let match = USER_FLAG.exec(text); match !== null; match = USER_FLAG.exec(text)) {
    const value = readValue(text, USER_FLAG.lastIndex);
    const colon = value?.text.indexOf(":") ?? -1;
    if (value === undefined || colon < 0) continue;
    const password = value.text.slice(colon + 1);
    // `-u 1000:1000` is a user and a group; `-u redis://…` is an address.
    if (password.startsWith("//") || /^\d+:\d+$/.test(value.text)) continue;
    if (isReference({ ...value, text: password })) continue;
    rewriter.hide(value.start + colon + 1, value.end);
  }
  return rewriter.done();
}

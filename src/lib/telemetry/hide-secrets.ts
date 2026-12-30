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
// Four kinds of match, because each misses what the others find:
//   - a known token format, wherever it appears;
//   - a value beside a name for it (`PASSWORD=`, a header, a JSON field, the
//     password half of an address), whatever the value looks like;
//   - a value a command takes as a secret (`curl -u`, `echo … | tool login`);
//   - a long random-looking run, whatever surrounds it.
//
// When in doubt it hides: a hidden word costs a reader a little context, and
// a kept secret costs a rotation. It must not hide past the value's own end,
// though — the server's guards read the filtered command, and a swallowed
// `&& git add -A` is one they cannot see. What it cannot catch is a short
// password given as a bare argument to a tool it does not know.
//
// It runs on every tool call, so every pattern and lookahead is bounded, and
// a value that is read and then kept is not read again.
import { Quotes, readCommands, spliceAt, type Command, type Span, type Word } from "./shell-words";

/** What stands in for a value. */
export const HIDDEN = "***";

/**
 * Formats that are a credential wherever they appear.
 *
 * None starts with `\b`: a key in a URL path (`/bot<token>`) or after an
 * escaped newline (`\n<token>`) has a letter touching it.
 */
const TOKEN_FORMATS: readonly RegExp[] = [
  /sk-(?:ant|proj|svcacct|admin|or)-[\w-]{12,}/g,
  /sk-[A-Za-z0-9]{32,}/g,
  /(?:sk|rk|pk)_(?:live|test)_\w{8,}/g,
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
  /eyJ[\w-]{10,400}\.eyJ[\w-]{10,4000}(?:\.[\w-]{0,2000})?/g,
  // An app password as mail providers print it: four words of four letters,
  // and nothing else between the quotes.
  /(?<=["'])[a-z]{4}(?: [a-z]{4}){3}(?=\\?["'])/g,
];

/** Where the text to hide starts and ends. */
type Range = readonly [start: number, end: number];

/** The longest value looked at in one go. */
const MAX_VALUE = 4000;

// ── Names ────────────────────────────────────────────────────────────────

/** Names a secret wherever it sits inside a longer name. */
const STRONG =
  "token|secret|passw(?:or)?d|passphrase|passcode|credential|authorization|" +
  // `SSHPASS=`, `DBPASS=`, but not `bypass=`.
  "(?<=[a-z])(?<!by|com|sur|tres|over|under)pass(?==)|" +
  "(?:api|access|master|auth|private|signing|encryption|account|shared|license)[_-]?key";
/** Short enough to sit inside other words, so it counts only as a word of its own. */
const SHORT = "cookie|key|pass|pwd|pw|tok|auth|otp|pin|sig|dsn|creds|jwt";

const SHORT_NAME = new RegExp(`^(?:${SHORT})$`, "i");
const NAME = new RegExp(`(?:(${STRONG})|(${SHORT}))([\\w-]{0,40})`, "gi");

/** Endings that make it the name of something about the secret, not the secret. */
const NOT_THE_VALUE =
  /(?:file|path|dir|names?|env|var|stdin|types?|counts?|limits?|length|ttl|usage|budget|policy|manager|used|left|per\w{0,8})$/i;

interface Name {
  readonly keyword: string;
  readonly suffix: string;
  /** A password, as opposed to a token or a key: even a short number is one. */
  readonly password: boolean;
}

/** Whether a match of {@link NAME}, with the text before it, names a secret. */
function readName(match: RegExpExecArray, before: string): Name | undefined {
  const short = match[2];
  const keyword = match[1] ?? short!;
  const suffix = match[3]!;
  if (NOT_THE_VALUE.test(suffix)) return undefined;
  if (short !== undefined) {
    const last = before.slice(-1);
    const hump = /[a-z0-9]/.test(last) && /[A-Z]/.test(short[0]!);
    if (/[A-Za-z]/.test(last) && !hump) return undefined;
    // `author`, `keyboard`, but not `passHash`.
    if (/^[A-Za-z]/.test(suffix) && !/^[a-z][A-Z]/.test(short.slice(-1) + suffix[0]!)) {
      return undefined;
    }
    // `key` alone is any map's key. It names a secret as part of a longer
    // name (`SIGNING_KEY`) or as a query parameter (`?key=`).
    if (/^key$/i.test(short) && !hump && !/[_?&-]$/.test(before)) return undefined;
  }
  return {
    keyword,
    suffix,
    password: /^(?:secret|passw|passphrase|passcode|pwd|pw|pass|otp|pin)/i.test(keyword),
  };
}

/** Whether a whole word (`DB_PASSWORD`, `/run/secrets/api-key`) names one. */
function namesSecret(word: string): boolean {
  if (/\s/.test(word)) return false;
  const text = word.slice(-120);
  NAME.lastIndex = 0;
  for (let match = NAME.exec(text); match !== null; match = NAME.exec(text)) {
    // In a path only the last part counts: `/run/secrets/db_password`.
    const last = !/[./\\]/.test(text.slice(NAME.lastIndex));
    if (last && readName(match, text.slice(0, match.index)) !== undefined) return true;
    NAME.lastIndex = match.index + 1;
  }
  return false;
}

// ── Values ───────────────────────────────────────────────────────────────

interface Value {
  readonly start: number;
  readonly end: number;
  /** The start of it, long enough to judge it by. */
  readonly text: string;
  /** The quote it was written in, or `""`. */
  readonly quote: string;
}

/** Variables, placeholders and what is already hidden: they say which secret, not what it is. */
const REFERENCE =
  /^(?:\$(?:env:)?[A-Za-z_]\w{0,80}|\$\{\{?[^}:=]{0,80}\}{0,2}|\$\(.*|\$|%\w{1,80}%|<[A-Za-z][A-Za-z _:-]{0,80}>|\{\{?[\w .$:/-]{0,80}\}{1,2}|\[[A-Za-z _-]{1,40}\]|(?:process|os|import)\.\w.*|\*+)["'`)\]},.:;/\\]*$/;
const LITERAL =
  /^(?:true|false|null|undefined|none|nil|string|number|boolean|yes|no|new|await|async|function|\.{2,3}|…|[=:?!]|[\])},.;]+)[\])},.;]*$/i;

function isReference(text: string, literalDollar = false): boolean {
  if (literalDollar && text.startsWith("$")) return false;
  return REFERENCE.test(text) || LITERAL.test(text);
}

/** `bash -c "…"`, `ssh host "…"`: what is inside is commands, not one value. */
const RUNS_ITS_TEXT = /(?:^|\s)(?:-\w{0,4}c|-Command|eval|exec\s[^\n]{0,60}|ssh\s[^\n]{0,60})\s+$/i;

/** Reads values out of one text, knowing its quotes and which of them hold commands. */
class ValueReader {
  private readonly quotes: Quotes;
  private wordStart = 0;
  private wordEnd = -1;

  constructor(
    readonly text: string,
    private readonly scripts: ReadonlySet<number> = new Set(),
  ) {
    this.quotes = new Quotes(text);
  }

  quoteAt(at: number): Span | undefined {
    return this.quotes.at(at);
  }

  lineEnd(at: number): number {
    const newline = this.text.indexOf("\n", at);
    return Math.min(newline < 0 ? this.text.length : newline, at + MAX_VALUE);
  }

  runsItsText(span: Span): boolean {
    return (
      this.scripts.has(span.open) ||
      RUNS_ITS_TEXT.test(this.text.slice(Math.max(0, span.open - 80), span.open))
    );
  }

  value(start: number, end: number, quote: string): Value | undefined {
    if (end <= start) return undefined;
    return { start, end, text: this.text.slice(start, Math.min(end, start + 300)), quote };
  }

  /** The quoted string or word at `at`, or nothing when no value starts there. */
  read(at: number): Value | undefined {
    const { text } = this;
    const outer = this.quoteAt(at);
    const limit = outer?.close ?? text.length;

    const splice = outer?.quote === text[at] ? spliceAt(text, at) : "";
    if (splice !== "" && at < limit) {
      const from = at + splice.length;
      const end = text.slice(from, Math.min(limit, from + MAX_VALUE)).indexOf(splice);
      return end < 0 ? this.word(from) : this.value(from, from + end, "'");
    }
    let slashes = 0;
    while (text[at + slashes] === "\\" && slashes < 7) slashes += 1;
    const quote = text[at + slashes] ?? "";
    if (quote === '"' || quote === "'" || quote === "`") {
      const open = at + slashes;
      if (outer !== undefined && open >= outer.close) {
        // The quote that ends the text the name is in. A value can still be
        // glued on behind it: `"TOKEN="value`.
        return /^[\s;|&,)\]}]?$/.test(text[open + 1] ?? "") ? undefined : this.word(open + 1);
      }
      const end = this.closing(open + 1, text.slice(at, open), quote, limit);
      if (end <= open + 1 && text[end] !== quote) return undefined;
      // `'hunt'"er2"`: more of the same word.
      if (
        outer === undefined &&
        slashes === 0 &&
        /^\W(?:\\?["']|[\w$@!#%+^])/.test(text.slice(end, end + 3))
      ) {
        const rest = this.word(end + 1);
        if (rest !== undefined) return this.value(open, rest.end, "");
      }
      return this.value(open + 1, end, quote);
    }
    return this.word(at);
  }

  /** Where a quoted value ends: its closing quote, or else no further than a new command. */
  private closing(from: number, escapes: string, quote: string, limit: number): number {
    const { text } = this;
    const end = Math.min(limit, from + MAX_VALUE);
    let lineEnd = -1;
    for (let i = from; i < end; i += 1) {
      const char = text[i];
      if (char === "\n" && lineEnd < 0) lineEnd = i;
      if (char === quote) {
        const splice =
          escapes === "" ? spliceAt(text, i) || (text[i + 1] === quote ? quote + quote : "") : "";
        if (splice !== "") {
          i += splice.length - 1;
          continue;
        }
        if (escapes === "") return i;
        if (text.slice(Math.max(from, i - escapes.length), i) === escapes)
          return i - escapes.length;
      } else if (char === "\\" && escapes === "" && quote === '"') i += 1;
    }
    // Never closed. It was cut short, or it was not an opening quote at all.
    const stop = lineEnd < 0 ? end : lineEnd;
    const next = /\s(?:&&|\|\|?|;|&)\s|;\s/.exec(text.slice(from, stop));
    return next === null ? stop : from + next.index;
  }

  /** The unquoted word at `at`, with any quoted parts glued to it. */
  private word(at: number): Value | undefined {
    if (at > this.wordStart && at < this.wordEnd) return this.value(at, this.wordEnd, "");
    const { text } = this;
    const outer = this.quoteAt(at);
    const limit = Math.min(outer?.close ?? text.length, at + MAX_VALUE);
    let i = at;
    while (i < limit) {
      const char = text[i]!;
      if (/\s/.test(char)) break;
      // The end of a string inside this one: `'\\''TOKEN=value'\\''`.
      if (char === outer?.quote && spliceAt(text, i) !== "") break;
      if (char === ";" || char === "|" || char === "&") {
        // Inside quotes these are ordinary characters until a new command
        // plainly starts.
        if (outer === undefined || /^[\s;|&]?$/.test(text[i + 1] ?? "")) break;
      }
      if (char === "\\") {
        if (/["'`]/.test(text[i + 1] ?? "") && outer !== undefined) break;
        if (/\s/.test(text[i + 1] ?? " ")) break;
        i += 2;
        continue;
      }
      if (outer === undefined && (char === '"' || char === "'")) {
        const glued = this.quoteAt(i + 1);
        if (glued?.open === i) {
          i = glued.close + 1;
          continue;
        }
      }
      i += 1;
    }
    this.wordStart = at;
    this.wordEnd = Math.min(i, text.length);
    return this.value(at, this.wordEnd, "");
  }
}

// ── A value beside its name ──────────────────────────────────────────────

/** What can stand between a name and its value. */
const CLOSERS = /["'`\\]{0,6}[\])}]{0,2}/y;
const ASSIGNS = /([ \t]{0,8})(:=|=>|={1,3}|:)([ \t]{0,8})/y;
const FALLS_BACK = /[ \t]{0,8}(?:\|\||\?\?)[ \t]{0,8}(?=["'`])/y;
const NEXT_ARGUMENT = /[ \t]{0,8},[ \t]{0,8}(?=["'`])/y;
const SPACE = /(?:[ \t]{0,8}[\\`]\r?\n[ \t]{0,40}|[ \t]{1,8})/y;

const AUTH_SCHEME = /^(?:bearer|basic|token|digest|apikey|bot|negotiate)[ \t]{1,8}/i;
/** Commands that store the word after a name: `setx NAME value`. */
const STORES_NEXT_WORD = /\b(?:setx|config\s+set|configure\s+set|set-secret)\b[^\n;|&]{0,200}$/i;
const HEADER_FLAG = /(?:-H|--header|-Headers?)[= \t]{0,4}$/;
const NEXT_COMMAND = /(?:^|\s)(?:&&|\|\|?|;)\s|;\s/;
const FLAG_BEFORE = /(?:^|[\s"'`(=\\])--?[\w-]*$/;

function sticky(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/** Ranges of here-document text that is written to a file rather than run. */
function lineIsData(data: readonly Range[], at: number, cursor: { index: number }): boolean {
  while (cursor.index < data.length && data[cursor.index]![1] <= at) cursor.index += 1;
  const range = data[cursor.index];
  return range !== undefined && range[0] <= at;
}

function findNamed(reader: ValueReader, data: readonly Range[], found: Range[]): void {
  const { text } = reader;
  const cursor = { index: 0 };
  const scan = new RegExp(NAME.source, NAME.flags);
  for (let match = scan.exec(text); match !== null; match = scan.exec(text)) {
    // Look again inside what was matched unless a value is found after it:
    // `NEXTAUTH_SECRET` reads as `AUTH` first, and then as `SECRET`.
    const nameEnd = scan.lastIndex;
    scan.lastIndex = match.index + 1;
    const before = text.slice(Math.max(0, match.index - 60), match.index);
    const name = readName(match, before);
    if (name === undefined) continue;

    const wordStart = match.index - /[\w-]*$/.exec(before)![0].length;
    let at = nameEnd + sticky(CLOSERS, text, nameEnd)![0].length;
    const assigns = sticky(ASSIGNS, text, at);
    const follows =
      assigns ??
      sticky(FALLS_BACK, text, at) ??
      (/\(\s*\\?["'`]$/.test(text.slice(Math.max(0, wordStart - 8), wordStart))
        ? sticky(NEXT_ARGUMENT, text, at)
        : null);
    const quotedName = at > nameEnd;

    if (follows === null) {
      const space = sticky(SPACE, text, nameEnd);
      if (space === null) continue;
      const value = reader.read(nameEnd + space[0].length);
      if (value === undefined || keepAfterSpace(name, before, value, text, match.index)) continue;
      found.push([value.start, value.end]);
      scan.lastIndex = Math.max(scan.lastIndex, value.end);
      continue;
    }

    at += follows[0].length;
    const separator = assigns?.[2] ?? "";
    let value = reader.read(at);

    // Three places where the value is the rest of the line or string rather
    // than one word: a header, a whole `-e "NAME=value"`, and a settings file
    // written from a here-document.
    if (value?.quote === "") {
      const outer = reader.quoteAt(at);
      let end = -1;
      if (outer !== undefined && wordStart === outer.open + 1) {
        // `"auth: bump to v2"` is a sentence; a header has a header's name.
        if (separator === ":") {
          const header =
            /^(?:(?:proxy-)?authorization|cookie|x-)/i.test(text.slice(wordStart, nameEnd)) ||
            HEADER_FLAG.test(text.slice(Math.max(0, outer.open - 20), outer.open));
          if (header || (name.password && /[_-]$/.test(before))) end = outer.close;
        } else if (
          !reader.runsItsText(outer) &&
          !NEXT_COMMAND.test(text.slice(value.end, Math.min(outer.close, value.end + MAX_VALUE)))
        ) {
          end = outer.close;
        }
      } else if (
        /(?:^|\n)[ \t]{0,40}(?:export[ \t]+|-[ \t]+)?$/.test(
          text.slice(Math.max(0, wordStart - 50), wordStart),
        )
      ) {
        const header = separator === ":" && /^(?:cookie|authorization)$/i.test(name.keyword);
        if (header || lineIsData(data, at, cursor)) end = reader.lineEnd(at);
      }
      if (end > value.end) {
        end = Math.min(end, reader.lineEnd(at));
        value = reader.value(value.start, end, "") ?? value;
      }
    }
    if (value === undefined) continue;
    if (quotedName && separator === ":" && value.quote === "") {
      // A bare JSON value ends where the next field starts.
      const field = /,[ \t]{0,8}\\{0,3}["']/.exec(value.text);
      if (field !== null) value = reader.value(value.start, value.start + field.index, "");
      if (value === undefined) continue;
    }

    if (/^authorization$/i.test(name.keyword)) {
      const scheme = AUTH_SCHEME.exec(value.text);
      if (scheme !== null)
        value = reader.value(value.start + scheme[0].length, value.end, value.quote);
      else if (AUTH_SCHEME.test(`${value.text} `))
        value = reader.read(sticky(SPACE, text, value.end) === null ? value.end : SPACE.lastIndex);
      if (value === undefined) continue;
    }

    const literalDollar =
      value.quote === "'" ||
      (reader.quoteAt(at)?.quote === "'" && !reader.runsItsText(reader.quoteAt(at)!));
    if (isReference(value.text, literalDollar)) continue;
    if (keepAssigned(name, before, value, separator, assigns, quotedName, text, wordStart))
      continue;
    found.push([value.start, value.end]);
    scan.lastIndex = Math.max(scan.lastIndex, value.end);
  }
}

function keepAfterSpace(
  name: Name,
  before: string,
  value: Value,
  text: string,
  at: number,
): boolean {
  if (isReference(value.text, value.quote === "'")) return true;
  if (FLAG_BEFORE.test(before)) {
    if (value.text.startsWith("-")) return true;
    return !name.password && /^s/i.test(name.suffix) && /^\d+$/.test(value.text);
  }
  if (STORES_NEXT_WORD.test(text.slice(Math.max(0, at - 240), at))) return false;
  // From here it is prose, or an argument to a tool it does not know.
  if (SHORT_NAME.test(name.keyword) && !before.endsWith("_")) return true;
  if (value.quote !== "") return value.text.length < 4 || /[\s./\\]/.test(value.text);
  const word = value.text.split(/\\[nrt]/, 1)[0]!;
  if (word.length < 6 || /^[-./\\([{]/.test(word) || /[/\\]/.test(word)) return true;
  return !(/\d/.test(word) && /[A-Za-z]/.test(word));
}

function keepAssigned(
  name: Name,
  before: string,
  value: Value,
  separator: string,
  assigns: RegExpExecArray | null,
  quotedName: boolean,
  text: string,
  wordStart: number,
): boolean {
  // `PWD` is the shell's own variable for the working directory.
  if (/^pwd$/i.test(name.keyword) && /^(?:~|\/|\.|[A-Za-z]:)/.test(value.text)) return true;
  const counted = !name.password || /^pass$/i.test(name.keyword);
  if (counted && /^\d+(?:\.\d+)?\W*$/.test(value.text)) {
    // `max_tokens: 4096`, `pass=3`: a count, not a value.
    if (/^s/i.test(name.suffix) || (value.quote === "" && /^\d{1,3}(?:\D|$)/.test(value.text))) {
      return true;
    }
  }
  if (value.quote !== "" || assigns === null) return false;

  const spaced = (assigns[1] ?? "") !== "" || (assigns[3] ?? "") !== "";
  // Code: a call, a comparison, a literal that starts here and holds others.
  if (separator.length > 1 && separator !== ":=" && !/\d/.test(value.text)) return true;
  if (spaced && /^(?:[A-Za-z_$][\w$.]{0,80}\(|[([{])/.test(value.text)) return true;
  // `feat/auth-token-v2:main` names a branch.
  if (separator === ":" && !spaced && !quotedName) {
    if (/[\w-]\/[\w./-]*$/.test(text.slice(Math.max(0, wordStart - 60), wordStart))) return true;
    // `npm run auth:migrate`.
    if (counted && SHORT_NAME.test(name.keyword) && /^[a-z][a-z:-]*$/.test(value.text)) return true;
  }
  // `Checks PASS: all green`, `grep cookie: headers.txt`. A longer name
  // (`X-Auth-Token:`) is a header or a setting, never prose.
  return (
    counted &&
    spaced &&
    !/[\w-]$/.test(before) &&
    value.text.length <= 14 &&
    /^[A-Za-z]?[a-z]*(?:\.[a-z]{1,4})?[^\w\s]*$/.test(value.text)
  );
}

/** `{"name": "DB_PASSWORD", "value": "…"}`, and the same in YAML. */
const NAME_THEN_VALUE =
  /\b(?:name|key)\\?["']?[ \t]{0,8}[:=][ \t]{0,8}\\?["']?([\w-]{1,80})\\?["']?[ \t]{0,8},?(?:\s|\\n|-){0,40}\\?["']?value\\?["']?[ \t]{0,8}[:=][ \t]{0,8}/gi;
/** `${NAME:-default}`: the default is the value when the variable is unset. */
const DEFAULT_VALUE = /\$\{(\w{1,80}):?[-=+]([^}\n]{1,400})/g;
const BEARER = /\bbearer[ \t]{1,8}(?=[\w.~+/=:-]{8})/gi;
const BASIC =
  /\bbasic[ \t]{1,8}(?=[A-Za-z0-9+/]{8,400}={0,2}(?![\w-]))(?=[A-Za-z+/]{0,40}[A-Z0-9=])/gi;
const SECURE_STRING = /ConvertTo-SecureString(?:[ \t]{1,8}-\w{1,20}){0,4}[ \t]{1,8}/gi;

function findPhrases(reader: ValueReader, found: Range[]): void {
  const { text } = reader;
  for (const [pattern, test] of [
    [NAME_THEN_VALUE, (match: RegExpExecArray) => namesSecret(match[1]!)],
    [BEARER, () => true],
    [BASIC, () => true],
    [SECURE_STRING, () => true],
  ] as const) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      if (!test(match)) continue;
      const value = reader.read(pattern.lastIndex);
      if (value === undefined || isReference(value.text, value.quote === "'")) continue;
      if (value.text.startsWith("-")) continue;
      found.push([value.start, value.end]);
      pattern.lastIndex = value.end;
    }
  }
  DEFAULT_VALUE.lastIndex = 0;
  for (let match = DEFAULT_VALUE.exec(text); match !== null; match = DEFAULT_VALUE.exec(text)) {
    if (!namesSecret(match[1]!) || isReference(match[2]!)) continue;
    found.push([DEFAULT_VALUE.lastIndex - match[2]!.length, DEFAULT_VALUE.lastIndex]);
  }
}

// ── An address with a password in it ─────────────────────────────────────

const ADDRESS_USER = /:\\?\/\\?\/[^\s:/@"'`\\]{0,200}:/g;

/** `scheme://user:password@host` — the password only, which may itself hold `@` or `/`. */
function findAddressPasswords(text: string, found: Range[]): void {
  ADDRESS_USER.lastIndex = 0;
  for (let match = ADDRESS_USER.exec(text); match !== null; match = ADDRESS_USER.exec(text)) {
    const start = ADDRESS_USER.lastIndex;
    const rest = /^[^\s"'`]*/.exec(text.slice(start, start + 300))![0];
    let at = rest.indexOf("@");
    if (at < 0) continue;
    // The host cannot hold an `@`, so a later one before the path is the real one.
    for (let next = at + 1; next < rest.length && !/[/?#\\,;)]/.test(rest[next]!); next += 1) {
      if (rest[next] === "@") at = next;
    }
    const password = rest.slice(0, at);
    // `host:8080/a@b` has a port there, not a password.
    if (password === "" || /^\d{1,5}\//.test(password)) continue;
    if (/^(?:\$[A-Z_][A-Z0-9_]*|\$\{[\w.]+\}|\$\(.*\)|<[A-Za-z _-]+>|\*+)$/.test(password))
      continue;
    found.push([start, start + at]);
    ADDRESS_USER.lastIndex = start + at;
  }
}

// ── A private key ────────────────────────────────────────────────────────

const KEY_BEGINS = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_ENDS = /-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
/** One line of a key's body, after a line break real or escaped. */
const KEY_LINE = /(?:\s|\\[nr]){1,8}(?:[\w-]{1,40}: ?[^\n\\]{1,200}|[A-Za-z0-9+/=]{4,2000})/y;

function findPrivateKeys(text: string, found: Range[]): void {
  KEY_BEGINS.lastIndex = 0;
  KEY_ENDS.lastIndex = 0;
  let end = KEY_ENDS.exec(text);
  for (let begin = KEY_BEGINS.exec(text); begin !== null; begin = KEY_BEGINS.exec(text)) {
    const from = KEY_BEGINS.lastIndex;
    while (end !== null && end.index < from) end = KEY_ENDS.exec(text);
    if (end !== null && end.index - from < 20_000) {
      found.push([begin.index, end.index + end[0].length]);
      continue;
    }
    // Cut before its last line, or only mentioned (`grep "BEGIN …" file`).
    let to = from;
    while (sticky(KEY_LINE, text, to) !== null) to = KEY_LINE.lastIndex;
    if (to > from + 24) found.push([begin.index, to]);
    KEY_BEGINS.lastIndex = to;
  }
}

// ── A value a command takes ──────────────────────────────────────────────

const PRINTS = /^(?:echo|printf|write-output|write-host)$/;
const SEARCHES =
  /^(?:grep|egrep|rg|sed|awk|head|tail|jq|tee|less|cat|wc|sort|find|git|findstr|select-string)$/;
const RUNS_CODE =
  /^(?:bash|sh|zsh|dash|ssh|wsl|pwsh|powershell|python[\d.]*|node|perl|ruby|php|psql|tsx)$/;
/** Every later argument is a command, with no `-c` to say so. */
const RUNS_ARGUMENTS =
  /^(?:ssh|wsl|pwsh|powershell|tmux|screen|eval|watch|xargs|parallel|nix-shell)$/;
const SECRET_FLAG = /^--?[\w-]*(?:password|passphrase|token|secret|credential|api-?key)[\w-]*$/i;

function toolName(word: Word | undefined): string {
  if (word === undefined || word.text.length > 300) return "";
  return word.text
    .slice(Math.max(word.text.lastIndexOf("/"), word.text.lastIndexOf("\\")) + 1)
    .replace(/\.exe$/i, "")
    .toLowerCase();
}

/** The command's own words, past `NAME=value`, `sudo` and the like. */
function skipPrefix(words: readonly Word[]): readonly Word[] {
  let first = 0;
  while (first < words.length - 1) {
    const word = words[first]!;
    if (
      !/^\w+=/.test(word.text) &&
      !/^(?:sudo|env|exec|time|npx|command|nohup|\{|!|then|do|if|elif|while|until|&)$/.test(
        word.text,
      )
    )
      break;
    first += 1;
  }
  return first === 0 ? words : words.slice(first);
}

/** `sudo -S`, `chpasswd`: a password is the first thing it reads. */
function readsPassword(command: Command): boolean {
  const { words } = command;
  for (let i = 0; i < words.length && i < 40; i += 1) {
    const tool = toolName(words[i]);
    if (/^(?:chpasswd|convertto-securestring)$/.test(tool)) return true;
    if (tool === "passwd" && words.some((word) => word.text === "--stdin")) return true;
    if (tool !== "sudo") continue;
    for (let j = i + 1; j < words.length && words[j]!.text.startsWith("-"); j += 1) {
      if (/^-[A-Za-z]*S|^--stdin$/.test(words[j]!.text)) return true;
      // `-u bob`, `-p ''`: the flag's own argument.
      if (/^-[ugphCDRT]$/.test(words[j]!.text)) j += 1;
    }
  }
  return false;
}

/** `gh secret set`, `docker login --password-stdin`, `vercel env add`. */
function takesSecret(command: Command): boolean {
  const words = skipPrefix(command.words);
  if (SEARCHES.test(toolName(words[0]))) return false;
  for (let i = 0; i < words.length && i < 40; i += 1) {
    const text = words[i]!.text;
    if (text.length > 80) continue;
    if (SECRET_FLAG.test(text)) return true;
    if (/^login$/i.test(text) && words[i - 1]?.text.startsWith("-") !== true) return true;
    if (i > 0 && i < 6 && /^secrets?(?::set)?$/i.test(text)) return true;
    if (i > 0 && /^env$/i.test(text) && /^(?:add|set|update)$/i.test(words[i + 1]?.text ?? ""))
      return true;
    if (/^[A-Z][A-Z0-9_]{3,}$/.test(text) && namesSecret(text)) return true;
  }
  return false;
}

/** Tools with a flag that takes a password, or one attached to it. */
const PASSWORD_FLAGS: readonly {
  readonly tool: RegExp;
  readonly needs?: RegExp;
  readonly next?: RegExp;
  readonly attached?: RegExp;
  /** The words after it belong to another command. */
  readonly once?: boolean;
}[] = [
  { tool: /^sshpass$/, once: true, next: /^-p$/, attached: /^-p(?=.)/ },
  { tool: /^(?:docker|podman|nerdctl|buildah|helm|az|oc|skopeo|crane)$/, needs: /^login$/, next: /^-p$/, attached: /^-p=?(?=.)/ }, // prettier-ignore
  { tool: /^(?:mysql|mariadb)(?:-?(?:dump|admin|import|check|sh))?$/, attached: /^-p(?=.)/ },
  { tool: /^mongo(?:sh|dump|restore|import|export)?$/, next: /^-p$/, attached: /^-p(?=.)/ },
  { tool: /^7z/, attached: /^-p(?=.)/ },
  { tool: /^(?:un)?zip$/, next: /^-P$/, attached: /^-P(?=.)/ },
  { tool: /^redis-cli$/, next: /^(?:-a|--pass|auth)$/i },
  { tool: /^ssh-keygen$/, next: /^-[NP]$/ },
  { tool: /^openssl$/, next: /^-(?:k|K)$/, attached: /^pass:(?=.)/ },
  { tool: /^smbclient$/, attached: /^(?:-U)?[^%\s]+%(?=.)/ },
];

const VALUE_FLAG = /^(?:--?value|--body|--secret-string|--plaintext|-b|-v)$/i;
const VALUE_ATTACHED = /^--?(?:value|body|secret-string|plaintext)=/i;
/** `-p 8080:80`, which a container named after a database is given too. */
const PORTS = /^(?:[\d.]+:)?\d{1,5}:\d{1,5}(?:\/\w+)?$/;
/** `-u name:password`, alone or behind flags that take nothing: `-su`. */
const CURL_FLAG = /^-[sSfkLIvigGjJlnNpqRaB0-9#]*([ubU])/;

function hideWord(text: string, word: Word, from: number, found: Range[]): void {
  const trim = word.quote === "" ? 0 : (word.end - word.start - word.text.length) >> 1;
  const start = Math.max(from, word.start + trim);
  const end = word.end - trim;
  if (
    end > start &&
    !isReference(text.slice(start, Math.min(end, start + 300)), word.quote === "'")
  ) {
    found.push([start, end]);
  }
}

/** Hides what follows the first `mark` in the word. */
function hideAfterMark(text: string, word: Word, mark: string, from: number, found: Range[]): void {
  const at = text.indexOf(mark, Math.max(word.start, from));
  if (at >= 0 && at < word.end) hideWord(text, word, at + mark.length, found);
}

function findCommandSecrets(text: string, commands: readonly Command[], found: Range[]): void {
  // Whether anything further along each pipeline takes a secret, last first.
  const feeds: boolean[] = new Array<boolean>(commands.length + 1).fill(false);
  for (let i = commands.length - 1; i >= 0; i -= 1) {
    feeds[i] =
      takesSecret(commands[i]!) ||
      readsPassword(commands[i]!) ||
      (commands[i]!.piped && feeds[i + 1]!);
  }

  commands.forEach((command, index) => {
    const words = skipPrefix(command.words);
    const tool = toolName(words[0]);
    const prints = PRINTS.test(tool);
    const takes = takesSecret(command);

    // Printed into something that stores it: a pipe, a `NAME=$(echo …)`, a file.
    const into = /([\w-]{1,80})=["']?\$\($/.exec(
      text.slice(Math.max(0, command.start - 90), command.start),
    );
    const redirect = words.findIndex((word) => /^\d?>>?/.test(word.text));
    const target =
      redirect < 0
        ? ""
        : words[redirect]!.text.replace(/^\d?>>?/, "") || (words[redirect + 1]?.text ?? "");
    const printed =
      (command.piped && feeds[index + 1] === true) ||
      (into !== null && namesSecret(into[1]!)) ||
      (target !== "" && namesSecret(target));
    if (printed && (prints || (words.length === 1 && words[0]!.quote !== ""))) {
      for (const word of words.slice(prints ? 1 : 0, redirect < 0 ? undefined : redirect)) {
        if (/^-\w{1,8}$/.test(word.text) || /^%[\w.-]{1,4}(?:\\n)?$/.test(word.text)) continue;
        hideWord(text, word, word.start, found);
      }
    }
    if (takes) {
      for (const body of command.heredocs) {
        const end = text[body.end - 1] === "\n" ? body.end - 1 : body.end;
        found.push([body.start, Math.max(body.start, end)]);
      }
    }
    // `printf 'DB_PASSWORD=%s\n' value`.
    const format =
      tool === "printf" ? /([\w-]{1,80})["']?[=:] ?["']?%s/.exec(words[1]?.text ?? "") : null;
    if (format !== null && namesSecret(format[1]!)) {
      for (const word of words.slice(2, redirect < 0 ? undefined : redirect)) {
        hideWord(text, word, word.start, found);
      }
    }

    findArgumentSecrets(text, words, tool, takes, takes || readsPassword(command), found);
  });
}

/** Whether a command's `--value` or `--body` is a secret's, and not a pull request's. */
function storesValue(words: readonly Word[], tool: string, takes: boolean): boolean {
  if (tool === "git") return false;
  if (tool === "gh" && !words.slice(1, 4).some((word) => /^(?:secret|variable)$/.test(word.text)))
    return false;
  return (
    takes ||
    words.some((word) => /^put-(?:parameter|secret)/.test(word.text) || namesSecret(word.text))
  );
}

function findArgumentSecrets(
  text: string,
  words: readonly Word[],
  tool: string,
  takes: boolean,
  reads: boolean,
  found: Range[],
): void {
  // The tool may be started by another: `docker exec db mysql …`, `timeout 9 curl …`.
  const tools = SEARCHES.test(tool) ? [] : words.slice(0, 40).map(toolName);
  const curl = tools.some((name) => /^(?:curl|https?|xh)$/.test(name));
  const rules = PASSWORD_FLAGS.flatMap((rule) => {
    const from = tools.findIndex((name) => rule.tool.test(name));
    if (from < 0) return [];
    if (rule.needs !== undefined && !words.some((word) => rule.needs!.test(word.text))) return [];
    return [{ rule, from, done: false }];
  });
  // Where `secrets set` or `create secret` ends.
  const stores = /^(?:set|put|add|create|import|update|write)$/i;
  const verb = words.findIndex(
    (word, i) =>
      i > 0 &&
      i < 8 &&
      ((stores.test(word.text) &&
        words.slice(0, i).some((earlier) => /^(?:secrets?|env|kv|vault)$/i.test(earlier.text))) ||
        (/^secrets?$/i.test(word.text) && i > 1 && stores.test(words[i - 1]!.text))),
  );
  let named: boolean | undefined;

  for (let i = 1; i < words.length; i += 1) {
    const word = words[i]!;
    const next = words[i + 1];
    const flag = word.text.slice(0, 200);

    if (flag === "<<<" && reads && next !== undefined) hideWord(text, next, next.start, found);

    if (curl) {
      const letter = CURL_FLAG.exec(flag);
      const long = /^--(user|proxy-user|cookie|auth)(=?)/.exec(flag) ?? /^-(a)$/.exec(flag);
      if (letter !== null || long !== null) {
        const cookie = letter?.[1] === "b" || long?.[1] === "cookie";
        const attached = letter !== null ? flag.length > letter[0].length : long![2] === "=";
        const holder = attached ? word : next;
        const from = attached ? word.start + (letter ?? long!)[0].length : (next?.start ?? 0);
        if (holder !== undefined && !text.slice(from, from + 12).includes("://")) {
          hideAfterMark(text, holder, cookie ? "=" : ":", from, found);
          // `-u key:` sends the key as the user, with no password.
          const key = cookie
            ? null
            : /^["']?([^\s"':$<*]{6,300}):["']?$/.exec(text.slice(from, holder.end));
          if (key !== null) {
            const start = from + key[0].indexOf(key[1]!);
            found.push([start, start + key[1]!.length]);
          }
        }
      }
    }
    for (const state of rules) {
      if (i <= state.from || state.done) continue;
      const { rule } = state;
      if (next !== undefined && rule.next?.test(flag) === true) {
        if (!PORTS.test(next.text)) hideWord(text, next, next.start, found);
        state.done = rule.once === true;
      }
      const attached = rule.attached?.exec(flag);
      if (attached != null && !PORTS.test(flag.slice(attached[0].length))) {
        hideWord(text, word, text.indexOf(attached[0], word.start) + attached[0].length, found);
        state.done = rule.once === true;
      }
    }

    const joined = VALUE_ATTACHED.exec(flag);
    if (joined !== null || (VALUE_FLAG.test(flag) && next !== undefined)) {
      named ??= storesValue(words, tool, takes || verb > 0);
      if (named && joined !== null) hideWord(text, word, word.start + joined[0].length, found);
      else if (named) hideWord(text, next!, next!.start, found);
    }
    if (verb > 0 && i > verb) {
      const pair = /^(?:--from-literal=)?[\w./-]{1,100}=/.exec(flag);
      if (pair !== null && (!flag.startsWith("--") || flag.startsWith("--from-literal"))) {
        hideAfterMark(text, word, pair[0], word.start, found);
      } else if (/^-b(?=.)/.test(flag)) hideWord(text, word, word.start + 2, found);
      // `secrets set NAME value`, but `env add NAME production`.
      const positional =
        i === verb + 2 && !/^[-<>]/.test(flag) && !/[-=]/.test(words[verb + 1]!.text.slice(0, 1));
      if (
        positional &&
        words.slice(0, verb).some((earlier) => /^secrets?$/i.test(earlier.text)) &&
        !words[verb + 1]!.text.includes("=")
      ) {
        hideWord(text, word, word.start, found);
      }
    }
  }
}

// ── Random-looking runs ──────────────────────────────────────────────────

const RUN = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;
/** Record ids that start with the time: a fixed length, and a first pair a random value has once in 1,300. */
const TIMED_ID = /(?<![A-Za-z0-9])(?:01[0-9A-HJKMNP-TV-Z]{24}|c[lm][a-z0-9]{23})(?![A-Za-z0-9])/g;
const COMMIT = /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g;

interface Shape {
  readonly letters: number;
  readonly digits: number;
  readonly vowels: number;
  readonly mixed: boolean;
  /** The share of characters that differ in kind from the one before. */
  readonly changes: number;
}

function shapeOf(text: string): Shape {
  let digits = 0;
  let vowels = 0;
  let changes = 0;
  let lower = 0;
  let last = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const kind = code < 58 ? 1 : code < 91 ? 2 : 3;
    if (kind === 1) digits += 1;
    else if (/[aeiou]/i.test(text[i]!)) vowels += 1;
    if (kind === 3) lower += 1;
    if (last !== 0 && last !== kind) changes += 1;
    last = kind;
  }
  const letters = text.length - digits;
  return {
    letters,
    digits,
    vowels: letters === 0 ? 1 : vowels / letters,
    mixed: lower > 0 && lower < letters,
    changes: changes / text.length,
  };
}

/**
 * Whether a run reads as generated rather than written.
 *
 * Words, paths and identifiers stay in one letter case for many characters
 * at a time, keep digits together, and are two fifths vowels. A generated
 * string does none of these, so its shape tells it apart without a list of
 * what is allowed.
 */
function looksRandom(run: string): boolean {
  const rest = run.replace(UUID, " ").replace(TIMED_ID, " ").replace(COMMIT, " ");
  const parts = rest.split(/[^A-Za-z0-9]+/).filter((part) => part !== "");
  for (const part of parts) {
    if (part.length < 20) continue;
    // Padding repeats a few characters; a value uses most of its alphabet.
    if (new Set(part.toLowerCase()).size < 8) continue;
    if (part.length >= 32 && /^[0-9a-f]+$/i.test(part)) return true;
    const shape = shapeOf(part);
    if (shape.digits > part.length * 0.9) continue;
    if (shape.digits >= 2 && shape.changes >= 0.18) return true;
    if (shape.digits >= 2 && shape.changes >= 0.12 && shape.vowels < 0.3) return true;
    // Every capital starts a word: `hasSymbolToStringTag`.
    if (/^[a-z]*(?:[A-Z][a-z]+)+$/.test(part)) continue;
    if (shape.mixed && shape.changes >= 0.35 && shape.vowels < 0.3) return true;
  }
  // Base64 and its URL-safe form, cut into parts by their own punctuation.
  const joined = parts.join("");
  if (joined.length < 24 || joined.length / parts.length < 5) return false;
  const shape = shapeOf(joined);
  return shape.mixed && shape.digits >= 1 && shape.changes >= 0.3 && shape.vowels < 0.28;
}

/** `/work/snapshots/a1B2…`: at least two parts are plain words. */
function isPath(run: string): boolean {
  const parts = run.split("/");
  return parts.filter((part) => /^[A-Za-z]?[a-z]{2,}(?:[_-][a-z]+)*$/.test(part)).length >= 2;
}

function hideRandomRuns(text: string): string {
  return text.replace(RUN, (run, offset: number) => {
    // A content digest is published on purpose, and names what was pulled.
    if (/sha(?:256|384|512)[:-]$/.test(text.slice(Math.max(0, offset - 7), offset))) return run;
    if (/^sha(?:256|384|512)-/.test(run) || !looksRandom(run)) return run;
    if (!isPath(run)) return HIDDEN;
    return run
      .split("/")
      .map((part) => (looksRandom(part) ? HIDDEN : part))
      .join("/");
  });
}

// ── All of it ────────────────────────────────────────────────────────────

function hideRanges(text: string, ranges: Range[]): string {
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = "";
  let kept = 0;
  for (const [start, end] of ranges) {
    if (end <= kept) continue;
    // Overlapping finds are one value.
    if (start >= kept) out += text.slice(kept, start) + HIDDEN;
    kept = end;
  }
  return out + text.slice(kept);
}

/** Where the quoted strings start that a command runs: `ssh host "…"`, `sh -c "…"`. */
function findScripts(commands: readonly Command[]): Set<number> {
  const scripts = new Set<number>();
  for (const { words } of commands) {
    let runs = false;
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i]!;
      const flag = words[i - 1]?.text ?? "";
      if (word.quote !== "" && (runs || /^(?:-\w{0,4}c|--?command|--run)$/i.test(flag))) {
        scripts.add(word.start);
      }
      if (i < 40 && RUNS_ARGUMENTS.test(toolName(word))) runs = true;
    }
  }
  return scripts;
}

function hideOnce(text: string): string {
  let out = text;
  for (const format of TOKEN_FORMATS) out = out.replace(format, HIDDEN);

  const found: Range[] = [];
  findPrivateKeys(out, found);
  findAddressPasswords(out, found);
  const commands = readCommands(out);
  const reader = new ValueReader(out, findScripts(commands));
  const data: Range[] = [];
  for (const command of commands) {
    if (command.heredocs.length === 0) continue;
    const words = skipPrefix(command.words);
    if (
      !/^(?:cat|tee)$/.test(toolName(words[0])) &&
      words.slice(0, 40).some((word) => RUNS_CODE.test(toolName(word)))
    )
      continue;
    for (const body of command.heredocs) data.push([body.start, body.end]);
  }
  data.sort((a, b) => a[0] - b[0]);
  findPhrases(reader, found);
  findNamed(reader, data, found);
  findCommandSecrets(out, commands, found);

  return hideRandomRuns(hideRanges(out, found));
}

/** `text` with every secret value it recognises replaced by {@link HIDDEN}. */
export function hideSecrets(text: string): string {
  // Hiding one value can bring the next into view, and the hook and the
  // ingest both run this: repeat until there is nothing left to hide.
  let out = text;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = hideOnce(out);
    if (next === out) return out;
    out = next;
  }
  return out;
}

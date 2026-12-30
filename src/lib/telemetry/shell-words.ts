// Just enough of a shell's grammar to know where a value ends.
//
// `hide-secrets.ts` has to answer two questions a pattern cannot: is this
// quote opening or closing, and which command does this word belong to. Both
// are answered here, over text that may be bash, PowerShell, JSON or prose,
// so nothing below fails on input it does not understand — it only becomes
// less sure where one word stops.
//
// Every function is linear in the text. A search that finds no closing quote
// is remembered, so a thousand unclosed quotes cost one search.

/** A quoted stretch: the positions of its two quote characters. */
export interface Span {
  readonly open: number;
  readonly close: number;
  readonly quote: string;
}

/**
 * How a quote is written inside a string of its own kind: `'it'\\''s'`. The
 * shell sees three strings glued together; whoever wrote it means one.
 */
export function spliceAt(text: string, at: number): string {
  if (text[at] === "'") {
    if (text.startsWith("'\\''", at)) return "'\\''";
    if (text.startsWith("'\"'\"'", at)) return "'\"'\"'";
  } else if (text[at] === '"' && text.startsWith('"\'"\'"', at)) return '"\'"\'"';
  return "";
}

/** Finds closing quotes, remembering which kinds have none left. */
class QuoteFinder {
  private readonly none = new Set<string>();
  constructor(
    private readonly text: string,
    private readonly to: number,
  ) {}

  /** The position of the quote closing the one at `open`, or -1. */
  close(open: number, escaped = false): number {
    const quote = this.text[open]!;
    const kind = escaped ? `\\${quote}` : quote;
    if (this.none.has(kind)) return -1;
    for (let i = open + 1; i < this.to; i += 1) {
      const char = this.text[i];
      if (escaped) {
        if (char === quote && this.text[i - 1] === "\\") return i;
      } else if (char === quote) {
        const splice = spliceAt(this.text, i);
        if (splice === "" || i + splice.length > this.to) return i;
        i += splice.length - 1;
      } else if (char === "\\" && quote === '"') i += 1;
    }
    this.none.add(kind);
    return -1;
  }
}

/** `don't`, `it's`: a letter on both sides, and one of the few endings a word takes. */
function isApostrophe(text: string, at: number): boolean {
  if (text[at] !== "'" || !/[A-Za-z]/.test(text[at - 1] ?? "")) return false;
  return /^(?:s|t|re|ve|ll|d|m)(?![\w'])/.test(text.slice(at + 1, at + 4));
}

/** Which quoted stretch each position sits in. */
export class Quotes {
  private readonly spans: Span[] = [];
  private readonly inside: Int32Array;

  constructor(text: string) {
    this.inside = new Int32Array(text.length + 1).fill(-1);
    const finder = new QuoteFinder(text, text.length);
    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      if (char === "\\") {
        i += 1;
        continue;
      }
      if (char !== "'" && char !== '"') continue;
      if (isApostrophe(text, i)) continue;
      // Glued to the end of a word with nothing after it: this closes a quote
      // whose opening was missed. Taking it as an opening one would turn every
      // later quote in the text inside out.
      if (/[\w.)\]}]/.test(text[i - 1] ?? "") && /^[\s;|&,)]?$/.test(text[i + 1] ?? "")) continue;
      const close = finder.close(i);
      if (close < 0) continue;
      this.inside.fill(this.spans.length, i + 1, close + 1);
      this.spans.push({ open: i, close, quote: char });
      i = close;
    }
  }

  /** The stretch `at` is in. Its closing quote counts as in it; its opening one does not. */
  at(at: number): Span | undefined {
    const index = this.inside[at] ?? -1;
    return index < 0 ? undefined : this.spans[index];
  }
}

/** One word of a command. `start`/`end` cover any quotes; `text` is what is between them. */
export interface Word {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  /** Set when the whole word is one quoted string. */
  readonly quote: string;
}

export interface Command {
  readonly start: number;
  readonly words: readonly Word[];
  /** Whether its output is piped into the next command in the list. */
  readonly piped: boolean;
  /** `<<EOF` bodies, without the closing line. */
  readonly heredocs: readonly { readonly start: number; readonly end: number }[];
}

const MAX_DEPTH = 3;

/**
 * The commands in `text`, including those inside quotes (`bash -c "…"`) and
 * substitutions, in the order they start at each level.
 */
export function readCommands(text: string): Command[] {
  const commands: Command[] = [];
  readRegion(text, 0, text.length, "", 0, commands);
  return commands;
}

function readRegion(
  text: string,
  from: number,
  to: number,
  /** The quote this region is written inside, or `""`. */
  outerQuote: string,
  depth: number,
  commands: Command[],
): void {
  const finder = new QuoteFinder(text, to);
  const escapedQuotes = outerQuote === '"';
  const nested: { from: number; to: number; quote: string }[] = [];
  const lastSplice = new Map<string, number>();
  let words: Word[] = [];
  let heredocs: { start: number; end: number }[] = [];
  let pending: string[] = [];
  let commandStart = from;
  let wordStart = -1;
  let quoted: { start: number; end: number; quote: string; mark: number } | undefined;

  const endWord = (at: number): void => {
    if (wordStart < 0) return;
    const whole = quoted !== undefined && quoted.start === wordStart && quoted.end === at;
    const trim = whole ? quoted!.mark : 0;
    words.push({
      start: wordStart,
      end: at,
      text: text.slice(wordStart + trim, Math.max(wordStart + trim, at - trim)),
      quote: whole ? quoted!.quote : "",
    });
    wordStart = -1;
    quoted = undefined;
  };
  const endCommand = (at: number, piped: boolean): void => {
    endWord(at);
    if (words.length > 0) commands.push({ start: commandStart, words, piped, heredocs });
    words = [];
    heredocs = [];
    commandStart = at + 1;
  };

  let i = from;
  while (i < to) {
    const char = text[i]!;
    const next = text[i + 1];

    if (char === "\n") {
      // A here-document's body starts on the next line, and belongs to the
      // command that asked for it.
      let after = i + 1;
      for (const tag of pending) {
        const start = after;
        let end = to;
        let line = start;
        after = to;
        while (line < to) {
          let stop = text.indexOf("\n", line);
          if (stop < 0 || stop > to) stop = to;
          if (stop - line < 200 && text.slice(line, stop).trim() === tag) {
            end = line;
            after = stop + 1;
            break;
          }
          line = stop + 1;
        }
        if (start >= end) continue;
        heredocs.push({ start, end });
        if (depth < MAX_DEPTH) nested.push({ from: start, to: end, quote: "" });
      }
      pending = [];
      endCommand(i, false);
      i = after;
      commandStart = after;
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      endWord(i);
      i += 1;
      continue;
    }
    if (
      (char === "\\" || char === "`") &&
      (next === "\n" || (next === "\r" && text[i + 2] === "\n"))
    ) {
      endWord(i);
      i += next === "\n" ? 2 : 3;
      continue;
    }
    const splice = outerQuote !== "" && char === outerQuote ? spliceAt(text, i) : "";
    if (splice !== "") {
      // A quoted word inside a script that is itself quoted.
      if (wordStart < 0) wordStart = i;
      const open = i + splice.length;
      if (!lastSplice.has(splice)) lastSplice.set(splice, text.lastIndexOf(splice, to - 1));
      const close = lastSplice.get(splice)! < open ? -1 : text.indexOf(splice, open);
      if (close < 0) {
        i = open;
        continue;
      }
      const end = close + splice.length;
      if (quoted === undefined) quoted = { start: i, end, quote: char, mark: splice.length };
      if (depth < MAX_DEPTH && /\s/.test(text.slice(open, close))) {
        nested.push({ from: open, to: close, quote: "" });
      }
      i = end;
      continue;
    }
    const escapedQuote = escapedQuotes && char === "\\" && next === '"';
    if (char === "\\" && !escapedQuote) {
      if (wordStart < 0) wordStart = i;
      i += 2;
      continue;
    }
    if ((char === "'" || char === '"' || escapedQuote) && !isApostrophe(text, i)) {
      const open = escapedQuote ? i + 1 : i;
      const close = finder.close(open, escapedQuote);
      if (wordStart < 0) wordStart = i;
      if (close < 0) {
        i = open + 1;
        continue;
      }
      if (quoted === undefined) {
        quoted = { start: i, end: close + 1, quote: text[open]!, mark: escapedQuote ? 2 : 1 };
      }
      const inner = escapedQuote ? close - 1 : close;
      if (depth < MAX_DEPTH && /\s/.test(text.slice(open + 1, inner))) {
        nested.push({ from: open + 1, to: inner, quote: escapedQuote ? "" : text[open]! });
      }
      i = close + 1;
      continue;
    }
    if (char === "<" && next === "<" && text[i + 2] !== "<") {
      const tag = /^<<-?[ \t]{0,4}["'\\]?(\w{1,60})["']?/.exec(text.slice(i, i + 80));
      if (tag !== null) {
        endWord(i);
        pending.push(tag[1]!);
        i += tag[0].length;
        continue;
      }
    }
    if (char === "<" && next === "<" && text[i + 2] === "<") {
      endWord(i);
      words.push({ start: i, end: i + 3, text: "<<<", quote: "" });
      i += 3;
      continue;
    }
    if (char === ";" || char === "|" || char === "&" || char === "(" || char === ")") {
      const doubled = next === char && char !== "(" && char !== ")";
      endCommand(i, char === "|" && !doubled);
      i += doubled ? 2 : 1;
      commandStart = i;
      continue;
    }
    if (wordStart < 0) wordStart = i;
    i += 1;
  }
  endCommand(to, false);
  for (const region of nested) {
    readRegion(text, region.from, region.to, region.quote, depth + 1, commands);
  }
}

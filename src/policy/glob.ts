/** Path patterns as `ask_first` and the built-in lists write them. */

const compiled = new Map<string, Bun.Glob>();

/** Whether `path` (relative, `/` separated) matches `pattern`. `**` spans directories, including none; dotfiles match. */
export function matches(pattern: string, path: string): boolean {
  let glob = compiled.get(pattern);
  if (!glob) {
    if (compiled.size >= 500) compiled.clear(); // patterns also come from agents (a Grep glob): no unbounded growth
    compiled.set(pattern, glob = new Bun.Glob(pattern));
  }
  return glob.match(path);
}

export const WILDCARD = /[*?[{]/;

/** As `matches`, for a wildcard a shell expands: at the start of a name `*`, `?` and `[` do not take in a leading dot. */
export function shellMatches(pattern: string, path: string): boolean {
  if (!matches(pattern, path)) return false;
  const want = pattern.split('/');
  const have = path.split('/');
  return want.includes('**') || want.length !== have.length || want.every((part, i) => part.startsWith('.') || !have[i]!.startsWith('.'));
}

/** Names are compared with case and Unicode form ignored: `.ENV` is `.env` on macOS, U+017F is `s`. */
export const fold = (s: string): string => s.normalize('NFKC').toLowerCase();

/** For a path with a wildcard in it, the folder everything it can match lies under; null for a plain path. */
export function globBase(path: string): string | null {
  if (!WILDCARD.test(path)) return null;
  const parts = path.split('/');
  return parts.slice(0, parts.findIndex(part => WILDCARD.test(part))).join('/') || '/';
}

const MAX_BRACES = 64;

/** The patterns a brace list stands for (`{a,b}/x` is `a/x` and `b/x`); null when there are more than 64 or a brace is left open. */
export function braces(pattern: string): string[] | null {
  const out: string[] = [];
  const todo = [pattern];
  while (todo.length) {
    const p = todo.pop()!;
    const close = p.indexOf('}');
    const open = close < 0 ? -1 : p.lastIndexOf('{', close);
    if (close < 0 && !p.includes('{')) out.push(p);
    else if (open < 0) return null;
    else for (const item of p.slice(open + 1, close).split(',')) todo.push(p.slice(0, open) + item + p.slice(close + 1));
    if (out.length + todo.length > MAX_BRACES) return null;
  }
  return out;
}

type Unit = '*' | '?' | { set: string } | string;   // a string is one literal character

/** One path part as units: `*`, `?`, a `[...]` set, or a character. */
function units(part: string): Unit[] {
  const out: Unit[] = [];
  for (let i = 0; i < part.length; i++) {
    const c = part[i]!;
    const close = c === '[' ? part.indexOf(']', i + 2) : -1;
    if (c === '*' || c === '?') {
      if (c !== '*' || out.at(-1) !== '*') out.push(c);
    } else if (close > 0) {
      out.push({ set: part.slice(i + 1, close) });
      i = close;
    } else {
      out.push(c === '\\' && i + 1 < part.length ? part[++i]! : c);
    }
  }
  return out;
}

/** Whether a `[...]` set can hold `c`. A range or a negation is taken to hold anything. */
const holds = (set: string, c: string): boolean => /^[!^]|.-./.test(set) || set.includes(c);
const same = (a: Unit, b: Unit): boolean => {
  if (a === '?' || b === '?') return true;
  if (typeof a === 'object') return typeof b === 'object' || holds(a.set, b as string);
  return typeof b === 'object' ? holds(b.set, a as string) : a === b;
};

/** Whether two lists, each with a "any run" item, can match one sequence. */
function meet<T>(a: T[], b: T[], run: (x: T) => boolean, alike: (x: T, y: T) => boolean): boolean {
  const seen = new Set<number>();
  const go = (i: number, j: number): boolean => {
    const key = i * (b.length + 1) + j;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    if (i < a.length && run(a[i]!) && (go(i + 1, j) || (j < b.length && go(i, j + 1)))) return true;
    if (j < b.length && run(b[j]!) && (go(i, j + 1) || (i < a.length && go(i + 1, j)))) return true;
    return i < a.length && j < b.length && !run(a[i]!) && !run(b[j]!) && alike(a[i]!, b[j]!) && go(i + 1, j + 1);
  };
  return go(0, 0);
}

// Whether there is a path both patterns match: `.e?v.production` meets the pattern for `.env.*` files, `*.ts` does not
// meet the one for `*.pem`. Brace lists are tried one by one; a pattern that cannot be read meets everything.
export function canMeet(a: string, b: string): boolean {
  const as = braces(a);
  const bs = braces(b);
  if (!as || !bs || a.length + b.length > 1024) return true;
  const part = (x: string, y: string): boolean => meet(units(x), units(y), u => u === '*', same);
  return as.some(x => bs.some(y => meet(x.split('/'), y.split('/'), p => p === '**', part)));
}

/**
 * A name filter from the grammar every matcher reads alike: letters, digits, `_ . - / @ + ( ) =`,
 * `*` and `**`, and brace lists of such text that are not nested. Returns the patterns it stands
 * for, in lower case; null for anything else (`[`, `?`, a back-slash, a quote, `;`, `$`, `!`, `#`,
 * which starts a comment for ripgrep, white space anywhere, more than 16 parts, more than four
 * parts that are only stars), which the caller takes as the widest thing it could be.
 */
export function simplePattern(piece: string): string[] | null {
  if (!/^[A-Za-z0-9_.\-/*{},@+()=]+$/.test(piece)) return null;
  let open = false;
  for (const c of piece) {
    if ((c === '{' && open) || (c === '}' && !open) || (c === ',' && !open)) return null;
    if (c === '{' || c === '}') open = c === '{';
  }
  const each = open ? null : braces(piece);
  if (!each || each.some(p => p.split('/').length > 16 || p.split('/').filter(part => /^\*+$/.test(part)).length > 4)) return null;
  return each.map(p => p.toLowerCase());
}

/** One part of a simple pattern, made ready: the text between its stars; a part with no star is one piece of text and must be the whole name. */
export type SimplePart = { chunks: string[]; star: boolean };
const anyRun = (want: SimplePart): boolean => want.star && want.chunks.length === 2 && want.chunks[0] === '' && want.chunks[1] === '';
/**
 * A simple pattern (as `simplePattern` gives it) cut at `/`, empty parts left out, each part made
 * ready for matching. A part that is only stars stands for any run of folders, and several of
 * them side by side for the same: they are folded into one.
 */
export const simpleParts = (pattern: string): SimplePart[] => pattern.split('/').filter(part => part !== '').map(part => ({ chunks: part.split(/\*+/), star: part.includes('*') }))
  .filter((part, k, all) => !(k > 0 && anyRun(part) && anyRun(all[k - 1]!)));

/** Whether a name matches one part: no backtracking, the text between the stars is found from left to right. */
export function partMatches(want: SimplePart, name: string): boolean {
  const { chunks } = want;
  if (!want.star) return chunks[0] === name;
  const last = chunks[chunks.length - 1]!;
  if (!name.startsWith(chunks[0]!)) return false;
  let at = chunks[0]!.length;
  for (let k = 1; k < chunks.length - 1; k++) {
    const found = name.indexOf(chunks[k]!, at);
    if (found < 0) return false;
    at = found + chunks[k]!.length;
  }
  return name.length - last.length >= at && name.endsWith(last);
}

/**
 * Whether a simple pattern of several parts takes in a file whose path, in lower case, has these
 * parts: by a folder above it, or by its path from any folder on the way. Wider than any one
 * matcher, on purpose. Each pair of a pattern part and a path part is tried once: the work is
 * their product, whatever the pattern. (A pattern of one part is a name at any depth: the caller
 * tries it against each name once.) `budget`: how much matching the caller has left for all its
 * patterns and files, counted in the pieces of text between stars that are looked for; once it is
 * spent the answer is yes, the stricter one.
 */
export function simpleMatches(want: SimplePart[], parts: string[], budget: { left: number } = { left: Infinity }): boolean {
  const width = parts.length + 1;
  const failed = new Uint8Array((want.length + 1) * width);
  const go = (i: number, j: number): boolean => {
    if (i === want.length || budget.left <= 0) return true;
    if (failed[i * width + j]) return false;
    budget.left -= want[i]!.chunks.length;
    const found = anyRun(want[i]!) ? go(i + 1, j) || (j < parts.length && go(i, j + 1)) : j < parts.length && partMatches(want[i]!, parts[j]!) && go(i + 1, j + 1);
    if (!found) failed[i * width + j] = 1;
    return found;
  };
  // from any folder on the way: the failures found from one start hold for the next
  for (let start = 0; start < parts.length; start++) if (go(0, start)) return true;
  return false;
}

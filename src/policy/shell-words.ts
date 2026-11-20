/**
 * A shell command line as words, without running it: its simple commands, quotes and backslashes
 * taken off, and what of it is not plain words (variables, substitutions, groups, here-documents)
 * marked as such, never guessed at.
 */

/** One simple command as written: `A=1 cmd arg > out`, and the operator that follows it. */
export interface Simple {
  assigns: string[];
  words: string[];
  /** Files it is redirected to or from. A copy of a descriptor (`2>&1`) is not one. `vague`: the target is not literal. */
  redirects: { write: boolean; target: string; vague?: true }[];
  /** Some redirection was written, a copy of a descriptor included. */
  redirected: boolean;
  /** Its standard input is redirected: `<`, `<>`, `<&3`. */
  stdin?: true;
  next: '' | ';' | '|' | '&&' | '||' | '&';
  /** Nothing but quoted and bare words: no assignment, redirection, backslash, `{}` or `|&`. */
  plain: boolean;
  /**
   * Something of it is more than words, assignments and redirections: `$`, a backtick, a brace, an
   * open quote. `'fed'`: nothing but a here-document or here-string, which is given to it as text.
   */
  odd?: true | 'fed';
  /** Which of `words` are not literal: what they hold is known only when the command runs. Such a word is kept as it was written. */
  vague?: boolean[];
  /** An assignment whose value is not literal. */
  vagueAssign?: true;
  /** The variables it names. */
  vars?: string[];
  /** The command lines inside it: `$(...)`, backticks, `<(...)`. */
  subs?: Simple[][];
  /** The text of a here-document or here-string given to it. `fedVague`: variables and substitutions are expanded in it. */
  fed?: string;
  fedVague?: true;
}

/** A command line as `scan` read it. */
export interface Line {
  simples: Simple[];
  /** The line is more than simple commands and the operators between them: a group, a sub-shell, an operator with nothing to work on. */
  odd: boolean;
  /** It nests deeper than drover follows. */
  deep: boolean;
  /** It holds a `#` comment. */
  comment?: true;
}

export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const MAX_DEPTH = 8;

/**
 * Reads a command line. `&&`, `||`, `;`, `|`, `&`, new lines and the brackets of groups and
 * sub-shells separate its simple commands. `known`: variables whose value is known (`HOME`), put in
 * place of their name.
 */
export function scan(text: string, known: Record<string, string> = {}): Line {
  const line: Line = { simples: [], odd: false, deep: false };
  const end = part(text, 0, null, line.simples, line, known, 0);
  if (end < text.length) line.odd = true;
  return line;
}

/** Reads from `from` up to the end, or up to the `)` that closes a substitution. Returns where it stopped. */
function part(text: string, from: number, closer: ')' | null, out: Simple[], line: Line, known: Record<string, string>, depth: number): number {
  if (depth > MAX_DEPTH) {
    line.deep = true;
    return text.length;
  }
  const fresh = (): Simple => ({ assigns: [], words: [], redirects: [], redirected: false, next: '', plain: true });
  let cur = fresh();
  let flags: boolean[] = [];
  let word: string | null = null;
  let vague = false;
  let pending: { write: boolean; copy: boolean; here?: true } | null = null;
  const docs: { to: Simple; delimiter: string; tabs: boolean; quoted: boolean }[] = [];
  const odd = () => {
    cur.odd = true;
  };
  const endWord = () => {
    if (word === null) return;
    if (pending?.here) {
      cur.fed = (cur.fed ?? '') + word;
      if (vague) cur.fedVague = true;
    } else if (!pending) {
      cur.words.push(word);
      flags.push(vague);
    } else if (!(pending.copy && /^(\d+|-)$/.test(word))) {
      cur.redirects.push(vague ? { write: pending.write, target: word, vague } : { write: pending.write, target: word });
    }
    pending = null;
    word = null;
    vague = false;
  };
  const endCommand = (next: Simple['next']) => {
    endWord();
    if (pending) line.odd = true;
    while (cur.words.length && ASSIGNMENT.test(cur.words[0]!)) {
      cur.assigns.push(cur.words.shift()!);
      if (flags.shift()) cur.vagueAssign = true;
      cur.plain = false;
    }
    if (cur.words.length || cur.assigns.length || cur.redirected) {
      cur.next = next;
      if (flags.some(Boolean)) cur.vague = flags;
      out.push(cur);
    } else if (next !== '' && next !== ';') {
      line.odd = true;
    }
    cur = fresh();
    flags = [];
  };
  const add = (s: string) => {
    word = (word ?? '') + s;
  };
  /** A command line inside this one. */
  const sub = (start: number): number => {
    const inner: Simple[] = [];
    const at = part(text, start, ')', inner, line, known, depth + 1);
    (cur.subs ??= []).push(inner);
    return at;
  };
  /** `$...` at `i`: what it stands for is put into the word when known, else the word is marked. Returns the last index it takes. */
  const dollar = (i: number): number => {
    const after = text[i + 1] ?? '';
    odd();
    if (after === '(' && text[i + 2] === '(') {
      // arithmetic: no command in it
      let open = 0;
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === '(') open++;
        else if (text[j] === ')' && --open === 0) break;
      }
      add(text.slice(i, j + 1));
      vague = true;
      return j;
    }
    if (after === '(') {
      const at = sub(i + 2);
      add(text.slice(i, at + 1));
      vague = true;
      return at;
    }
    if (after === '{') {
      let open = 0;
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === '{') open++;
        else if (text[j] === '}' && --open === 0) break;
      }
      const inner = text.slice(i + 2, j);
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(inner)?.[0] ?? '';
      if (name) (cur.vars ??= []).push(name);
      if (name === inner && Object.hasOwn(known, name)) add(known[name]!);
      else {
        // `${X:-$(cmd)}`: a default may hold a command
        if (/\$\(|`/.test(inner)) (cur.subs ??= []).push(scan(inner.slice(name.length), known).simples);
        add(text.slice(i, j + 1));
        vague = true;
      }
      return j;
    }
    if (after === "'") {
      // $'...': backslashes in it are read by the shell
      let j = i + 2;
      for (; j < text.length && text[j] !== "'"; j++) if (text[j] === '\\') j++;
      add(text.slice(i, j + 1));
      vague = true;
      return j;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1, i + 257))?.[0];
    if (name) {
      (cur.vars ??= []).push(name);
      if (Object.hasOwn(known, name)) add(known[name]!);
      else {
        add(`$${name}`);
        vague = true;
      }
      return i + name.length;
    }
    if (/[?$!#@*\-0-9]/.test(after)) {
      add(`$${after}`);
      vague = true;
      return i + 1;
    }
    add('$');
    return i;
  };
  const backtick = (i: number): number => {
    let j = i + 1;
    for (; j < text.length && text[j] !== '`'; j++) if (text[j] === '\\') j++;
    odd();
    if (depth + 1 > MAX_DEPTH) line.deep = true;
    else (cur.subs ??= []).push(scan(text.slice(i + 1, j).replace(/\\([`\\$])/g, '$1'), known).simples);
    add(text.slice(i, j + 1));
    vague = true;
    return j;
  };

  let open = 0;
  let i = from;
  for (; i < text.length; i++) {
    const c = text[i]!;
    const after = text[i + 1];
    if (c === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) {
        // an open quote: the rest is one word, and nobody knows where it ends
        odd();
        add(text.slice(i + 1));
        vague = true;
        i = text.length;
        break;
      }
      add(text.slice(i + 1, close));
      i = close;
    } else if (c === '"') {
      word ??= '';
      for (i++; text[i] !== '"'; i++) {
        const d = text[i];
        if (d === undefined) {
          odd();
          vague = true;
          break;
        }
        const escaped = d === '\\' ? text[i + 1] : undefined;
        if (escaped === '\n') i++; // a line continued
        else if (escaped !== undefined && '"\\$`'.includes(escaped)) word += text[++i];
        else if (d === '$') i = dollar(i);
        else if (d === '`') i = backtick(i);
        else word += d;
      }
    } else if (c === '#' && word === null) {
      // a comment up to the end of the line: nothing in it is quoting or a command
      const stop = text.indexOf('\n', i);
      line.comment = true;
      i = (stop < 0 ? text.length : stop) - 1;
    } else if (c === '\\') {
      if (after === undefined) {
        odd();
        break;
      }
      if (after !== '\n') add(after);
      cur.plain = false;
      i++;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '\n' || c === ';') {
      endCommand(';');
      if (c === '\n') {
        // the here-documents asked for on this line follow it
        for (const doc of docs.splice(0)) {
          const lines: string[] = [];
          let at = i + 1;
          for (;;) {
            const stop = text.indexOf('\n', at);
            const one = text.slice(at, stop < 0 ? text.length : stop);
            at = stop < 0 ? text.length : stop + 1;
            if ((doc.tabs ? one.replace(/^\t+/, '') : one) === doc.delimiter) break;
            lines.push(one);
            if (stop < 0) break;
          }
          doc.to.fed = (doc.to.fed ?? '') + lines.join('\n');
          if (!doc.quoted && /[$`]/.test(doc.to.fed)) doc.to.fedVague = true;
          i = at - 1;
        }
      }
    } else if (c === '|') {
      if (after === '&') cur.plain = false;
      if (after === '|' || after === '&') i++;
      endCommand(after === '|' ? '||' : '|');
    } else if (c === '&' && after === '&') {
      i++;
      endCommand('&&');
    } else if (c === '&' && after !== '>') {
      endCommand('&');
    } else if (c === '>' || c === '<' || c === '&') {
      // `2>` and `&>`: digits just before the operator are a descriptor, not a word
      if (word !== null && /^\d+$/.test(word) && !vague) word = null;
      else endWord();
      if (pending) line.odd = true;
      if (c === '&') i++;
      const op = text[i]!;
      let write = op === '>';
      const then = text[i + 1];
      cur.plain = false;
      cur.redirected = true;
      if (op === '<' && then !== '(' && then !== '<') cur.stdin = true;
      if (then === '(') {
        // <(...) and >(...): a command whose output or input stands in for a file
        odd();
        const at = sub(i + 2);
        add(text.slice(i, at + 1));
        vague = true;
        i = at;
        continue;
      }
      if (op === '<' && then === '<') {
        cur.odd ??= 'fed';
        if (text[i + 2] === '<') {
          i += 2;
          pending = { write: false, copy: false, here: true };
          continue;
        }
        i += 2;
        const tabs = text[i] === '-';
        if (tabs) i++;
        while (text[i] === ' ' || text[i] === '\t') i++;
        const m = /^(?:'([^']*)'|"([^"]*)"|\\?([^\s;|&<>()'"]+))/.exec(text.slice(i, i + 200));
        if (!m) {
          line.odd = true;
          i--;
          continue;
        }
        docs.push({ to: cur, delimiter: m[1] ?? m[2] ?? m[3]!, tabs, quoted: m[3] === undefined || m[0].startsWith('\\') });
        i += m[0].length - 1;
        continue;
      }
      if ((op === '>' && (then === '>' || then === '|')) || (op === '<' && then === '>')) {
        write = true;
        i++;
      }
      const copy = text[i + 1] === '&';
      if (copy) i++;
      pending = { write, copy };
    } else if (c === '$') {
      i = dollar(i);
    } else if (c === '`') {
      i = backtick(i);
    } else if (c === '(') {
      // a sub-shell, a function's `()`, an array, a case pattern: what stands around it is still commands
      line.odd = true;
      open++;
      endCommand(';');
    } else if (c === ')') {
      if (open > 0) open--;
      else if (closer) {
        endCommand('');
        return i;
      }
      line.odd = true;
      endCommand(';');
    } else if (c === '{' && after === '}') {
      // what `find -exec` and `xargs -I` put a name in place of: no expansion
      if (word !== null || !/^[\s;|&]?$/.test(text[i + 2] ?? '')) odd();
      add('{}');
      cur.plain = false;
      i++;
    } else if ((c === '{' || c === '}') && word === null && /^[\s;|&)]?$/.test(after ?? '')) {
      line.odd = true; // the brackets of a group
      if (c === '}') endCommand(';');
    } else {
      if (c === '{' || c === '}') odd(); // a brace list: `forms` in shell.ts expands it
      add(c);
    }
  }
  endCommand('');
  if (closer) line.odd = true; // the substitution was never closed
  return i;
}

const all = (simples: Simple[]): Simple[] => simples.flatMap(s => [s, ...(s.subs ?? []).flatMap(all)]);

/**
 * The simple commands of a command line, when it is nothing but words, assignments, redirections
 * and `&&`, `||`, `;`, `|`, `&`, new lines. Null for anything more: `$`, a backtick, a bracket, a
 * brace other than a lone `{}`, a here-document, an open quote, an operator with nothing to work on.
 */
export function read(command: string): Simple[] | null {
  const line = scan(command);
  return line.odd || line.deep || line.simples.some(s => s.odd) ? null : line.simples;
}

/**
 * The simple commands of a command line as word lists, when it is nothing but words and `&&`, `||`,
 * `;`, `|`, new lines. Null for anything else: what `read` cannot read, and also a redirection, a
 * backslash, `&`, or a command that starts with `NAME=...`.
 */
export function split(command: string): string[][] | null {
  const simples = read(command);
  return simples && simples.every(s => s.plain && s.next !== '&') ? simples.map(s => s.words) : null;
}

/** Every simple command of a line, those inside substitutions included. */
export const everySimple = (line: Line): Simple[] => all(line.simples);

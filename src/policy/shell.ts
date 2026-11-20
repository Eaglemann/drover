/**
 * Reading a shell command line without running it: its simple commands, the class of power it
 * needs, every path it names, what it writes and deletes, what it searches. What cannot be read is
 * never guessed at: the command is marked, and the policy does not allow it.
 */
import { lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { realPaths } from './actions';

export type ShellClass = 'drover' | 'read' | 'commit' | 'exec';

/** One simple command as written: `A=1 cmd arg > out`, and the operator that follows it. */
export interface Simple {
  assigns: string[];
  words: string[];
  /** Files it is redirected to or from. A copy of a descriptor (`2>&1`) is not one. */
  redirects: { write: boolean; target: string }[];
  /** Some redirection was written, a copy of a descriptor included. */
  redirected: boolean;
  next: '' | ';' | '|' | '&&' | '||' | '&';
  /** Nothing but quoted and bare words: no assignment, redirection, backslash, `{}` or `|&`. */
  plain: boolean;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/**
 * The simple commands of a command line, quotes and backslashes taken off. `&&`, `||`, `;`, `|`,
 * `&` and new lines separate them. Null when it cannot be read: `$`, a backtick, a bracket, a brace
 * other than a lone `{}`, a here-document, an open quote, an operator with nothing to work on.
 */
export function read(command: string): Simple[] | null {
  const out: Simple[] = [];
  const fresh = (): Simple => ({ assigns: [], words: [], redirects: [], redirected: false, next: '', plain: true });
  let cur = fresh();
  let word: string | null = null;
  let pending: { write: boolean; copy: boolean } | null = null;
  let bad = false;
  const endWord = () => {
    if (word === null) return;
    if (!pending) cur.words.push(word);
    else if (!(pending.copy && /^(\d+|-)$/.test(word))) cur.redirects.push({ write: pending.write, target: word });
    pending = null;
    word = null;
  };
  const endCommand = (next: Simple['next']) => {
    endWord();
    if (pending) bad = true;
    while (cur.words.length && ASSIGNMENT.test(cur.words[0]!)) {
      cur.assigns.push(cur.words.shift()!);
      cur.plain = false;
    }
    if (cur.words.length || cur.assigns.length || cur.redirected) {
      cur.next = next;
      out.push(cur);
    } else if (next !== '' && next !== ';') {
      bad = true;
    }
    cur = fresh();
  };
  for (let i = 0; i < command.length && !bad; i++) {
    const c = command[i]!;
    const after = command[i + 1];
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? '') + command.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      word ??= '';
      for (i++; command[i] !== '"'; i++) {
        const d = command[i];
        if (d === undefined || d === '$' || d === '`') return null;
        const escaped = d === '\\' ? command[i + 1] : undefined;
        if (escaped === '\n') i++; // a line continued
        else if (escaped !== undefined && '"\\$`'.includes(escaped)) word += command[++i];
        else word += d;
      }
    } else if (c === '\\') {
      if (after === undefined) return null;
      if (after !== '\n') word = (word ?? '') + after;
      cur.plain = false;
      i++;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '\n' || c === ';') {
      endCommand(';');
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
      if (word !== null && /^\d+$/.test(word)) word = null;
      else endWord();
      if (pending) return null;
      if (c === '&') i++;
      const op = command[i]!;
      let write = op === '>';
      const then = command[i + 1];
      if (then === '(' || (op === '<' && then === '<')) return null;
      if ((op === '>' && (then === '>' || then === '|')) || (op === '<' && then === '>')) {
        write = true;
        i++;
      }
      const copy = command[i + 1] === '&';
      if (copy) i++;
      pending = { write, copy };
      cur.plain = false;
      cur.redirected = true;
    } else if (c === '{' && word === null && after === '}' && /^[\s;|&]?$/.test(command[i + 2] ?? '')) {
      word = '{}'; // what `find -exec` and `xargs -I` put a name in place of: no expansion
      cur.plain = false;
      i++;
    } else if ('`$(){}'.includes(c)) {
      return null;
    } else {
      word = (word ?? '') + c;
    }
  }
  endCommand('');
  return bad ? null : out;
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

const list = (names: string): Set<string> => new Set(names.split(' '));
const READ = list('ls cat head tail wc rg grep find tree stat file diff sort uniq cut jq pwd echo printf expr which basename dirname realpath true test [');
/** Their arguments are text or numbers, not paths. */
const NOT_PATHS = list('echo printf expr true test [ pwd');
/** They list names and read no content. */
const NAMES_ONLY = list('ls find tree stat du basename dirname realpath which');
const SHELLS = list('sh bash zsh dash ksh fish');
const CD = list('cd pushd chdir');
/** The program a word names: its base name; zsh takes `=git` for the path of `git`. */
const program = (word: string): string => basename(word).replace(/^=/, '');
const KEYWORDS = list('if then else elif do while until ! time');
/** Wrappers whose options are known, so the command behind them is read as if they were not there. */
const TRANSPARENT = list('command builtin exec nohup nice timeout env');
const WRAPPER_VALUES: Record<string, string[]> = {
  env: ['-u', '--unset'], nice: ['-n', '--adjustment'], timeout: ['-s', '--signal', '-k', '--kill-after'], exec: ['-a'],
};
/** Programs that do not run their arguments as commands. Any other program may: each of its words is tried as one. */
const KNOWN = new Set([...READ, ...NOT_PATHS, ...SHELLS, ...list('git cd pushd chdir popd rm rmdir unlink shred truncate mv cp rsync tee mkdir touch chmod'
  + ' chown ln tar sed awk npm pnpm yarn bun node deno python python3 pytest pip pip3 uv cargo go make just tsc eslint prettier jest vitest docker'
  + ' curl wget sleep kill export unset source . alias set printenv declare typeset eval xargs ssh scp sftp nc telnet')]);
const REMOVERS = list('rm rmdir unlink shred truncate');
const PACKAGE_RUNNERS = list('npm pnpm yarn bun');
const GIT_READ = list('status diff log show blame rev-parse ls-files grep');
const GIT_VALUES = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source'];
/** Options of `git branch` and `git tag` that only list. */
const GIT_LIST = /^(-a|-r|-v|-vv|-l|-n\d*|--all|--remotes|--verbose|--list|--show-current|--column(=.*)?|--no-column|--color(=.*)?|--no-color|--sort=.*|--format=.*|--(no-)?(contains|merged)|--points-at|-i|--ignore-case)$/;
const GIT_LIST_MODE = /^(-l|--list|-n\d*|--(no-)?(contains|merged)|--points-at)$/;
/** Long options of the read commands that run a program or write a file. Any shortening of one counts, as the tools accept it. */
const RUNS_OR_WRITES = ['--pre', '--output', '--open-files-in-pager', '--ext-diff', '--compress-program', '--hostname-bin', '--compile', '--pager'];
const FIND_ACTS = ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'];
/** Short options, alone or in a group, that write a file: `sort -o`, `tree -o` and `-R`, `file -C`. */
const SHORT_WRITES: Record<string, RegExp> = { sort: /^-[A-Za-z0-9]*o/, tree: /^-[A-Za-z0-9]*[oR]/, file: /^-[A-Za-z0-9]*C/ };
const RG_VALUES = /^(-[gtTABCmefjdMEr]|--(glob|iglob|type|type-not|type-add|regexp|file|max-count|max-depth|after-context|before-context|context|sort|sortr|threads|encoding|replace|max-columns|max-filesize|colors|engine|field-match-separator|field-context-separator|path-separator))$/;
const GREP_VALUES = /^(-[efABCmd]|--(regexp|file|after-context|before-context|context|max-count|max-depth|include|exclude|exclude-dir|exclude-from))$/;
const DEV = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/** `git [options] sub rest...`: its sub-command, behind the options that come first. */
export function gitCall(args: string[]): { sub: string; rest: string[]; alias: boolean; dir: string | null; settings: string[] } {
  let i = 0;
  let dir: string | null = null;
  const settings: string[] = [];
  while (i < args.length && args[i]!.startsWith('-')) {
    const o = args[i++]!;
    const eq = o.startsWith('--') ? o.indexOf('=') : -1;
    const value = eq > 0 ? o.slice(eq + 1) : GIT_VALUES.includes(o) ? args[i++] ?? '' : '';
    if (o === '-C') dir = dir === null || isAbsolute(value) ? value : `${dir}/${value}`;
    if (o === '-c' || o.startsWith('--config-env') || o.startsWith('--exec-path=')) settings.push(o.startsWith('--exec-path') ? 'alias.' : value);
  }
  // An alias made on the spot, or another folder of git programs: the sub-command is then not what it says.
  return { sub: args[i] ?? '', rest: args.slice(i + 1), alias: settings.some(s => /^alias\./i.test(s)), dir, settings };
}

function runsOrWrites(word: string, git: boolean): boolean {
  if (git ? /^-[A-Za-z0-9]*O/.test(word) : word.startsWith('-O')) return true;
  const name = word.split('=')[0]!;
  if (git && name.startsWith('--pre')) return false; // `git log --pretty`: git has no `--pre`
  return name.length > 2 && name.startsWith('--') && RUNS_OR_WRITES.some(o => o.startsWith(name) || name.startsWith(o));
}

/** Whether `rg`, `grep` and the like go down into folders, by their options. */
const deep = (args: string[]): boolean => args.some(w => /^-[A-Za-z]*[rR]/.test(w) || w === '--recursive' || w === '--dereference-recursive');
const operands = (args: string[]): string[] => {
  const end = args.indexOf('--');
  return [...args.slice(0, end < 0 ? args.length : end).filter(w => !w.startsWith('-')), ...(end < 0 ? [] : args.slice(end + 1))];
};
/** `env`, `printenv`, `set`, `export -p`, `declare -p`, `jq -n env`: they print the environment. */
function dumpsEnv(name: string, args: string[]): boolean {
  if (name === 'printenv') return true;
  if (name === 'env') return args.every(w => w.startsWith('-') || ASSIGNMENT.test(w));
  if (name === 'set') return args.length === 0;
  if (name === 'export' || name === 'declare' || name === 'typeset') return args.length === 0 || (operands(args).length === 0 && args.some(w => /^-[a-zA-Z]*p/.test(w)));
  return name === 'jq' && args.some(w => /\benv\b|\$ENV\b/.test(w));
}

/** The class of one simple command, by itself. `cd` counts as reading: where it leads is for the caller to check. */
function simpleClass(s: Simple): ShellClass {
  const [first = '', ...args] = s.words;
  if (s.assigns.length || s.next === '&' || s.redirects.some(r => r.write && !DEV.test(r.target))) return 'exec';
  if (CD.has(first)) return 'read';
  if (first === 'git') {
    const [sub = '', ...rest] = args;
    if (sub === 'add' || sub === 'commit') return 'commit';
    if (sub === 'branch' || sub === 'tag') {
      const listing = rest.filter(w => w.startsWith('-')).every(w => GIT_LIST.test(w)) && (rest.every(w => w.startsWith('-')) || rest.some(w => GIT_LIST_MODE.test(w)));
      return listing ? 'read' : 'exec';
    }
    if (!GIT_READ.has(sub)) return 'exec';
    // A blob named by its hash, or the list of hashes: what it holds cannot be told from the command.
    if (sub === 'show' && rest.some(w => /^[0-9a-f]{4,64}$/i.test(w))) return 'exec';
    if (sub === 'ls-files' && rest.some(w => /^-[a-zA-Z]*s|^--stage/.test(w))) return 'exec';
    return args.some(w => runsOrWrites(w, true)) ? 'exec' : 'read';
  }
  if (!READ.has(first) || dumpsEnv(first, args)) return 'exec';
  if (first === 'find' && args.some(w => FIND_ACTS.includes(w))) return 'exec';
  if (Object.hasOwn(SHORT_WRITES, first) && args.some(w => SHORT_WRITES[first]!.test(w))) return 'exec';
  // `uniq in out` writes `out`; a lone `-` is standard input and counts as the first
  if (first === 'uniq' && args.filter(w => w === '-' || !w.startsWith('-')).length > 1) return 'exec';
  return args.some(w => runsOrWrites(w, false)) ? 'exec' : 'read';
}

const ORDER: ShellClass[] = ['drover', 'read', 'commit', 'exec'];
const isDrover = (simples: Simple[], cli: string): boolean => simples.length === 1 && simples[0]!.words[0] === cli
  && ['done', 'ask'].includes(simples[0]!.words[1] ?? '') && !simples[0]!.assigns.length && !simples[0]!.redirected && simples[0]!.next === '';
const classOf = (simples: Simple[] | null, cli: string): ShellClass => {
  if (!simples || simples.length === 0) return 'exec';
  return isDrover(simples, cli) ? 'drover' : ORDER[Math.max(...simples.map(s => ORDER.indexOf(simpleClass(s))))]!;
};

/** The most demanding class among the command's simple commands. `cli` is the run's own `drover` command. */
export function classify(command: string, cli: string): ShellClass {
  return classOf(read(command), cli);
}

export interface Target {
  path: string; remove: boolean;
  /** Everything inside `path`, which may itself stay. */
  within?: boolean;
  /** Of what is inside, only names matching this (`find -name`). */
  only?: string;
}

/** One simple command, the wrappers before it taken off; also one found inside another (`sh -c`, `find -exec`, `xargs`). */
export interface Command {
  /** Base name of the program it runs; `''` for text that could not be read. */
  name: string;
  args: string[];
  /** As its words were written, for matching a project's `never_auto` entries. */
  text: string;
  /** Base names of the words that may be the program run: `name`, and every word of a program drover does not know. */
  heads: string[];
  /** It gets more than is written (behind `xargs`), or it is not known what it runs. */
  unknown: boolean;
  cls: ShellClass;
  /** The real path of everything a word of it may name. */
  named: string[];
  /** What it writes or deletes, as far as its words tell. */
  writes: Target[];
  /** It deletes, and what is not known. */
  unknownTargets: boolean;
  /** It goes down into the folders it is given. */
  descends: boolean;
  /** It lists names and reads no content. */
  namesOnly: boolean;
  /** It reads the content of what lies under these folders: `hidden` when hidden and ignored files are read too. */
  search: { roots: string[]; hidden: boolean } | null;
  dumpsEnv: boolean;
  /** Variables set for it, on the line or through `env`. */
  env: string[];
  /** Where its relative paths are taken from. */
  bases: string[];
}

export interface Parsed {
  cls: ShellClass;
  /** The first word is the run's own `drover` command. */
  cliFirst: boolean;
  /** Every simple command found. For the `drover` command: its one command, nothing resolved. */
  commands: Command[];
  /** Some of it could not be read. `commands` then holds what could, and the pieces of the rest as words. */
  opaque: boolean;
  /** The line itself could not be read, not only a script inside it. */
  unread: boolean;
  /** Why it cannot be judged at all (too many words, a word that cannot be resolved), or null. */
  over: string | null;
  /** Real folders the top-level `cd`s lead to. */
  cds: string[];
  /** Quoted text given to a program that may run it, which could not be read as a command. */
  loose: string[];
}

export const MAX_WORDS = 256;
const MAX_FORMS = 800;
const MAX_CDS = 5;

const expand = (word: string): string => {
  if (word === '~' || word.startsWith('~/')) return homedir() + word.slice(1);
  return word.startsWith('~') ? join(dirname(homedir()), word.slice(1)) : word;
};

/** Every way a word may name a path: itself, the parts around `=`, `:` and `,`, what is glued to option letters, `~` expanded. */
function forms(word: string): string[] {
  const out = new Set<string>();
  const add = (w: string) => {
    if (w === '' || (w !== word && /^\/+$/.test(w))) return; // a lone `/` cut out of `s/a/b/` or `-d/` is not the root folder
    out.add(w);
    if (w.startsWith('~')) out.add(expand(w)).add(w.replace(/^~\+(\/|$)/, './'));
  };
  add(word);
  for (const piece of word.split(/[=:,]/)) add(piece);
  if (/^-[^-]/.test(word)) for (let i = 2; i < word.length; i++) add(word.slice(i)); // `-bf/path`, `-f.env`, `-I../x`
  return [...out];
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
const exists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Reads a command line for the policy. `cli` is the run's `drover` command, `cwd` the real folder
 * the command runs in.
 */
export function parse(command: string, cli: string, cwd: string): Parsed {
  const top = read(command);
  const out: Parsed = { cls: classOf(top, cli), cliFirst: top ? top[0]?.words[0] === cli : [cli, `"${cli}"`, `'${cli}'`].some(c => command.trimStart().startsWith(`${c} `)), commands: [], opaque: top === null, unread: top === null, over: null, cds: [], loose: [] };
  let used = 0;
  let cds = 0;
  const resolve = (form: string, bases: string[]): string[] => {
    const found: string[] = [];
    for (const base of isAbsolute(form) ? ['/'] : bases) {
      if (++used > MAX_FORMS) out.over ??= 'it names too many things';
      if (out.over) return found;
      try {
        found.push(...realPaths(base, form));
      } catch {
        out.over = `drover cannot tell where ${form.slice(0, 60)} leads`;
      }
    }
    return found;
  };
  const paths = (words: string[], bases: string[]): string[] => [...new Set(words.flatMap(forms).flatMap(f => resolve(f, bases)))];
  const blank = (name: string, args: string[], bases: string[]): Command => ({
    name, args, text: [name, ...args].join(' '), heads: [name], unknown: false, cls: 'exec', named: [], writes: [], unknownTargets: false,
    descends: false, namesOnly: false, search: null, dumpsEnv: false, env: [], bases,
  });
  const pieces = (text: string): string[] => {
    const found = [...new Set(text.split(/[\s'"`$(){}<>|;&=,:\\]+/))].filter(piece => piece !== '' && !/^\/+$/.test(piece));
    if (found.length > MAX_WORDS) out.over ??= 'it is too long';
    return out.over ? [] : found;
  };
  /** Text that could not be read: its pieces are judged as words of a command that may do anything with them. */
  const unread = (text: string, bases: string[]) => {
    out.opaque = true;
    const c = blank('', [], bases);
    // `$HOME` and `$PWD` are the two variables whose value is known here.
    const known = text.replace(/\$(HOME\b|\{HOME\})/g, homedir()).replace(/\$(PWD\b|\{PWD\})/g, cwd);
    c.named = paths(pieces(`${text} ${known}`), bases);
    c.descends = true;
    out.commands.push(c);
  };
  const script = (text: string, bases: string[], depth: number) => {
    const simples = depth < 4 ? read(text) : null;
    if (simples) run(simples, bases, depth + 1);
    else unread(text, bases);
  };

  /** One simple command: `words` after any assignment. `given`: what `{}` stands for when `find` runs it. */
  const build = (s: Simple | null, words: string[], from: string[], depth: number, given?: string[]): Command => {
    let bases = from;
    let i = 0;
    let unknown = false;
    let wrapper = '';
    const set = [...(s?.assigns ?? [])];
    for (;;) {
      const w = program(words[i] ?? '');
      if (KEYWORDS.has(words[i] ?? '')) {
        i++;
        continue;
      }
      if (!TRANSPARENT.has(w)) break;
      wrapper = w;
      let waited = w !== 'timeout';
      for (i++; i < words.length; i++) {
        const o = words[i]!;
        if (w === 'env' && ASSIGNMENT.test(o)) {
          set.push(o);
          continue;
        }
        if (!o.startsWith('-')) {
          if (waited) break;
          waited = true; // the time `timeout` is given
        } else if (w === 'env' && (o === '-C' || o === '--chdir' || o.startsWith('--chdir='))) {
          const dir = o.includes('=') ? o.slice(o.indexOf('=') + 1) : words[++i] ?? '';
          bases = bases.map(b => (isAbsolute(dir) ? dir : `${b}/${dir}`));
        } else if (w === 'env' && /^(-S|--split-string)/.test(o)) {
          unknown = true; // the rest is one string split again: any word may be the command
        } else if (WRAPPER_VALUES[w]?.includes(o)) {
          i++;
        }
      }
    }
    const name = program(words[i] ?? '') || (wrapper === 'env' ? 'env' : ''); // `env` with no command prints the environment
    if (/[*?[]/.test(name) && name !== '[') out.over ??= 'the program it runs is a wildcard';
    const args = words.slice(i + 1);
    const c = blank(name, args, bases);
    const quoted: string[] = [];
    c.text = words.join(' ');
    c.cls = s && i === 0 && words[0] === name ? simpleClass(s) : 'exec';
    const strange = unknown || (name !== '' && !KNOWN.has(name));
    c.env = set;
    c.heads = strange ? words.slice(i).filter(w => !w.startsWith('-')).map(program) : [name];
    if (PACKAGE_RUNNERS.has(name)) c.heads.push(...(['exec', 'x', 'dlx'].includes(args[0] ?? '') ? args : args.slice(0, 1)).map(program));
    c.dumpsEnv = dumpsEnv(name, args);
    c.namesOnly = NAMES_ONLY.has(name) || NOT_PATHS.has(name);
    const git = name === 'git' ? gitCall(args) : null;
    if (git?.dir != null) bases = c.bases = bases.map(b => (isAbsolute(git.dir!) ? git.dir! : `${b}/${git.dir}`));

    // `~` is the home folder unless it was quoted, which is not known here: both are judged.
    const target = (word: string, remove: boolean, within?: boolean): Target[] => [...new Set([word, expand(word)])].flatMap(w => resolve(w, bases))
      .map(path => (within ? { path, remove, within } : { path, remove }));
    const ops = operands(args);
    c.writes = (s?.redirects ?? []).filter(r => r.write && !DEV.test(r.target)).flatMap(r => target(r.target, false));
    if (REMOVERS.has(name)) {
      c.writes.push(...ops.flatMap(w => (given && w === '{}' ? given.flatMap(g => target(g, true, true)) : target(w, true))));
      if (ops.some(w => w === '{}') && !given) c.unknownTargets = true;
    } else if (name === 'mv' || name === 'cp' || name === 'rsync' || name === 'tee' || name === 'ln' || name === 'install') {
      const into = args.find(w => /^(-t|--target-directory)/.test(w)) !== undefined;
      const wipes = name === 'rsync' && args.some(w => /^--(del|remove-source)/.test(w));
      ops.forEach((w, at) => {
        const dest = name === 'tee' || into || at === ops.length - 1;
        if (name === 'mv' && (!dest || into)) c.writes.push(...target(w, true));
        if (dest) c.writes.push(...target(w, wipes, wipes));
      });
    } else if (name === 'uniq') {
      // its second file is its output; a lone `-` is standard input and counts as the first
      c.writes.push(...args.filter(w => w === '-' || !w.startsWith('-')).slice(1).flatMap(w => target(w, false)));
    } else if (name === 'sort' || name === 'tree') {
      args.forEach((w, at) => {
        if (/^-[A-Za-z0-9]*o$/.test(w) || w === '--output') c.writes.push(...target(args[at + 1] ?? '', false));
        else if (w.startsWith('--output=')) c.writes.push(...target(w.slice(9), false));
      });
    } else if (name === 'dd') {
      c.writes.push(...args.filter(w => w.startsWith('of=')).flatMap(w => target(w.slice(3), false)));
    } else if (git?.sub === 'rm' || git?.sub === 'mv') {
      const moved = operands(git.rest);
      c.writes.push(...moved.flatMap((w, at) => target(w, git.sub === 'rm' || at < moved.length - 1)));
    } else if (git?.sub === 'restore' || git?.sub === 'checkout') {
      // Paths it puts back are writes of them. `restore --staged` alone touches the index only.
      const index = git.sub === 'restore' && git.rest.some(w => w === '--staged' || /^-[a-zA-Z]*S/.test(w)) && !git.rest.some(w => w === '--worktree' || /^-[a-zA-Z]*W/.test(w));
      const dashes = git.rest.indexOf('--');
      const named = dashes >= 0 ? git.rest.slice(dashes + 1) : operands(git.rest.filter((w, at) => !['-s', '--source'].includes(git.rest[at - 1] ?? '')));
      // `git checkout x` without `--`: a branch, unless there is such a path
      const put = git.sub === 'restore' || dashes >= 0 ? named : named.filter(w => w === '.' || resolve(w, bases).some(exists));
      if (!index) c.writes.push(...put.flatMap(w => target(w, false, true)));
    }
    // A deleting program somewhere behind a program that is not known to pass its words on unchanged.
    const reads = REMOVERS.has(name) || git || c.cls === 'read' || NOT_PATHS.has(name) || SHELLS.has(name) || ['find', 'xargs', 'eval'].includes(name);
    if (!reads && args.some(w => REMOVERS.has(basename(w)))) c.unknownTargets = true;

    if (name === 'find') {
      // `find -L dir ...`: its own options come before the folders it starts from
      const first = args.findIndex(w => !/^-([HLPEXdsx]+|O\d|D)$/.test(w));
      const rest = first < 0 ? [] : args.slice(first);
      const starts = rest.slice(0, rest.findIndex(w => /^[-(!]/.test(w)) < 0 ? rest.length : rest.findIndex(w => /^[-(!]/.test(w)));
      const roots = starts.length ? starts : ['.'];
      // `-name x`: only such names; `-type d`: folders only, so no file's name (`/` is in none)
      const named = args.findIndex(w => w === '-name' || w === '-iname');
      const only = args[args.indexOf('-type') + 1] === 'd' && args.includes('-type') ? '/' : named < 0 ? undefined : args[named + 1];
      const narrowed = (t: Target): Target => (only === undefined ? t : { ...t, only });
      if (args.includes('-delete')) c.writes.push(...roots.flatMap(r => target(r, true, true)).map(narrowed));
      for (let at = 0; at < args.length; at++) {
        if (!['-exec', '-execdir', '-ok', '-okdir'].includes(args[at]!)) continue;
        const end = args.findIndex((w, j) => j > at && (w === ';' || w === '+'));
        const inner = args.slice(at + 1, end < 0 ? args.length : end);
        const ran = build(null, inner, bases, depth + 1, roots);
        ran.writes = ran.writes.map(t => (t.within ? narrowed(t) : t));
        // Any program but one that deletes or only lists is taken to read what it is handed.
        if (!REMOVERS.has(ran.name) && !ran.namesOnly && inner.includes('{}')) ran.search = { roots: roots.flatMap(r => resolve(r, bases)), hidden: true };
        at = end < 0 ? args.length : end;
      }
    } else if (name === 'xargs') {
      let at = 0;
      while (at < args.length && args[at]!.startsWith('-')) at += /^-[InPLsdEaJR]$/.test(args[at]!) ? 2 : 1;
      const ran = build(null, args.slice(at), bases, depth + 1);
      ran.unknown = true;
      if (REMOVERS.has(ran.name)) ran.unknownTargets = true;
    } else if (name === 'eval') {
      script(args.join(' '), bases, depth);
    } else if (SHELLS.has(name)) {
      const flag = args.findIndex(w => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
      if (flag >= 0) script(args[flag + 1] ?? '', bases, depth);
    } else if (name !== 'git' && !READ.has(name) && !NOT_PATHS.has(name)) {
      // Quoted text given to a program that may run it: read as a command when it can be, else kept for the word rules.
      for (const w of args.filter(a => /[\s;|&'"()$`<>]/.test(a))) {
        const simples = depth < 4 ? read(w) : null;
        if (simples) run(simples, bases, depth + 1);
        else quoted.push(w);
      }
      out.loose.push(...quoted);
    }

    c.descends = (name === 'find' || name === 'rg' || name === 'tree' || name === 'du' || name === 'tar' || name === 'rsync')
      || (['grep', 'ls', 'cp', 'rm', 'chmod', 'chown', 'chgrp', 'diff'].includes(name) && deep(args));
    const rgAll = args.some(w => /^-[a-zA-Z.]*[u.]/.test(w) || /^--(hidden|unrestricted|no-ignore|files-from)/.test(w));
    if (name === 'rg' || (name === 'grep' && deep(args)) || (name === 'diff' && deep(args)) || git?.sub === 'grep') {
      // The first operand is what is searched for, unless an option gives it; one that is no file means the current folder is searched.
      // an option's value standing after it (`-g '*.ts'`, `-A 3`) is not a place to search
      const valued = name === 'rg' ? RG_VALUES : GREP_VALUES;
      const own = git ? git.rest : args;
      const all = operands(own.filter((w, at) => !valued.test(own[at - 1] ?? '')));
      const where = args.some(w => /^(-e|-f|--regexp|--file|--files)/.test(w)) || name === 'diff' ? all : all.slice(1);
      const found = where.flatMap(w => resolve(w, bases));
      c.search = { roots: found.length && found.every(exists) ? found : [...found, ...resolve('.', bases)], hidden: name !== 'rg' || rgAll };
    }
    c.named = NOT_PATHS.has(name) ? paths(words.slice(0, i + 1), bases) : paths(words.filter(w => !(given && w === '{}')), bases);
    c.named.push(...paths(quoted.flatMap(pieces), bases));
    if (s) c.named.push(...paths(s.redirects.map(r => r.target), bases), ...paths(s.assigns.map(a => a.slice(a.indexOf('=') + 1)), bases));
    out.commands.push(c);
    return c;
  };

  /** The commands of one line or script, in order, `cd` followed. */
  function run(simples: Simple[], from: string[], depth: number): void {
    let bases = from;
    const been = new Set(from);
    if (simples.reduce((n, s) => n + s.words.length, 0) > MAX_WORDS) out.over ??= 'it is too long';
    simples.forEach((s, k) => {
      if (out.over) return;
      const c = build(s, s.words, bases, depth);
      // echo ... | sh: the text is the script
      const piped = simples[k + 1];
      if (s.next === '|' && (c.name === 'echo' || c.name === 'printf') && piped && SHELLS.has(basename(piped.words[0] ?? ''))
        && !piped.words.some(w => /^-[a-zA-Z]*c/.test(w)) && operands(piped.words.slice(1)).length === 0) script(c.args.join(' '), bases, depth);
      // zsh may take a folder's name alone as a `cd` to it
      const alone = !CD.has(c.name) && c.name !== 'popd' && s.words.length === 1 && c.bases.some(b => isDir(isAbsolute(s.words[0]!) ? s.words[0]! : `${b}/${s.words[0]}`));
      if ((!CD.has(c.name) && c.name !== 'popd' && !alone) || s.next === '|' || s.next === '&' || simples[k - 1]?.next === '|') return;
      if (++cds > MAX_CDS) out.over ??= 'it changes folder too many times';
      const dir = alone ? s.words[0]! : expand(operands(c.args).at(-1) ?? '~');
      // Back to an earlier folder (`cd -`, `popd`): any of those it has been in.
      const back = c.name === 'popd' || dir === '-' || dir.startsWith('~-');
      const led = back ? [...been] : c.bases.map(b => (isAbsolute(dir) ? dir : `${b}/${dir}`));
      if (depth === 0 && !alone && c.name !== 'popd') out.cds.push(...(back ? [...been] : [dir]).flatMap(d => resolve(d, c.bases)));
      // Only `cd x && ...` is sure to run the rest in `x`: after `;` or `||`, or when the `cd` itself may be skipped, either folder may be the one.
      bases = s.next === '&&' && simples[k - 1]?.next !== '||' ? led : [...new Set([...bases, ...led])];
      for (const b of bases) been.add(b);
    });
  }

  if (out.cls === 'drover') {
    out.commands.push(blank(cli, top![0]!.words.slice(1), [cwd]));
    return out;
  }
  if (top) run(top, [cwd], 0);
  else unread(command, [cwd]);
  return out;
}

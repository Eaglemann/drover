/**
 * Reading a shell command line without running it: its simple commands as word lists, the class
 * of power it needs, and every path it names. What cannot be read safely is never guessed at: it
 * is the most demanding class, `exec`.
 */
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { realPaths } from './actions';

export type ShellClass = 'drover' | 'read' | 'commit' | 'exec';

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/**
 * The simple commands of a command line, each as its words with the quotes removed. `&&`, `||`,
 * `;`, `|` and new lines separate commands. Null when it cannot be split safely: outside single
 * quotes a backtick, `$`, `<`, `>`, a lone `&`, a bracket, a brace or a backslash, an open quote,
 * or a command that starts with `NAME=...`.
 */
export function split(command: string): string[][] | null {
  const out: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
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
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '\n' || c === ';') {
      endCommand();
    } else if (c === '|') {
      if (command[i + 1] === '|') i++;
      endCommand();
    } else if (c === '&') {
      if (command[i + 1] !== '&') return null;
      i++;
      endCommand();
    } else if ('`$<>(){}\\'.includes(c)) {
      return null;
    } else {
      word = (word ?? '') + c;
    }
  }
  endCommand();
  return out.some(w => ASSIGNMENT.test(w[0]!)) ? null : out;
}

const READ = new Set(('ls cat head tail wc rg grep find tree stat file diff sort uniq cut jq pwd echo which basename dirname'
  + ' realpath true test').split(' '));
const GIT_READ = new Set('status diff log show blame rev-parse ls-files grep cat-file'.split(' '));
/** Long options of the read commands that run a program or write a file. Any shortening of one counts, as the tools accept it. */
const RUNS_OR_WRITES = ['--pre', '--output', '--open-files-in-pager', '--ext-diff', '--compress-program', '--hostname-bin', '--compile', '--pager'];
const FIND_ACTS = ['-delete', '-exec', '-ok', '-fprint', '-fls'];
/** Short options, alone or in a group, that write a file: `sort -o`, `tree -o` and `-R`, `file -C`. */
const SHORT_WRITES: Record<string, RegExp> = { sort: /^-[A-Za-z0-9]*o/, tree: /^-[A-Za-z0-9]*[oR]/, file: /^-[A-Za-z0-9]*C/ };

function runsOrWrites(word: string): boolean {
  if (/^-[A-Za-z0-9]*O/.test(word)) return true;
  const name = word.split('=')[0]!;
  return name.length > 2 && name.startsWith('--') && RUNS_OR_WRITES.some(o => o.startsWith(name) || name.startsWith(o));
}

function simpleClass(words: string[]): ShellClass {
  const [first = '', second = ''] = words;
  if (first === 'git') {
    if (second === 'add' || second === 'commit') return 'commit';
    if (!GIT_READ.has(second)) return 'exec';
  } else if (!READ.has(first)) {
    return 'exec';
  } else if (first === 'find' && words.some(w => FIND_ACTS.some(act => w.startsWith(act)))) {
    return 'exec';
  } else if (Object.hasOwn(SHORT_WRITES, first) && words.some(w => SHORT_WRITES[first]!.test(w))) {
    return 'exec';
  } else if (first === 'uniq' && words.filter(w => !w.startsWith('-')).length > 2) {
    return 'exec'; // its second file is written
  } else if (first === 'jq' && words.some(w => /\benv\b|\$ENV\b/.test(w))) {
    return 'exec'; // prints the environment, which a command that only reads files has no word for
  }
  return words.some(runsOrWrites) ? 'exec' : 'read';
}

const ORDER: ShellClass[] = ['drover', 'read', 'commit', 'exec'];

/** The most demanding class among the command's simple commands. `cli` is the run's own `drover` command. */
export function classify(command: string, cli: string): ShellClass {
  const commands = split(command);
  if (!commands || commands.length === 0) return 'exec';
  if (commands.length === 1 && commands[0]![0] === cli && ['done', 'ask'].includes(commands[0]![1] ?? '')) return 'drover';
  return ORDER[Math.max(...commands.map(words => ORDER.indexOf(simpleClass(words))))]!;
}

export interface Parsed {
  /** Every simple command found, those of a script given as one word (`sh -c "..."`) included. */
  commands: string[][];
  /** Each of them as text, without the words that were read as scripts of their own. */
  plain: string[];
  /** Some of it could not be split, or holds `$` or a backtick: the words below are not all it can do. */
  opaque: boolean;
  /** The folders its relative paths may be taken from: `cwd`, then where each `cd` leads. */
  bases: string[];
  /** The real path of everything a word, or a piece of the text that looks like one, may name. */
  paths: string[];
}

const expand = (word: string): string => {
  if (word === '~' || word.startsWith('~/')) return homedir() + word.slice(1);
  return word.startsWith('~') ? join(dirname(homedir()), word.slice(1)) : word;
};

/** The real paths one word may name, from each of `bases`. `~` is the home folder, `~+` the current one; `-o/path` also names `/path`. */
export function wordPaths(word: string, bases: string[]): string[] {
  const out = new Set<string>();
  for (const form of new Set([word, expand(word), /^-[A-Za-z](.*[^\/].*)$/.exec(word)?.[1] ?? word, word.replace(/^~\+(\/|$)/, './')])) {
    for (const base of isAbsolute(form) ? ['/'] : bases) {
      try {
        for (const path of realPaths(base, form)) out.add(path);
      } catch { /* not a path that exists anywhere: nothing to judge */ }
    }
  }
  return [...out];
}

export function parse(command: string, cwd: string): Parsed {
  const commands: string[][] = [];
  const plain: string[] = [];
  let opaque = /[$`]/.test(command);
  const add = (text: string, depth: number) => {
    const found = split(text);
    if (!found) {
      opaque = true;
      return;
    }
    for (const words of found) {
      commands.push(words);
      const scripts = depth < 3 ? words.filter(w => /[\s;|&]/.test(w)) : [];
      plain.push(words.filter(w => !scripts.includes(w)).join(' '));
      for (const script of scripts) add(script, depth + 1);
    }
  };
  add(command, 0);
  const bases = [cwd];
  for (const words of commands) {
    if ((words[0] !== 'cd' && words[0] !== 'pushd') || bases.length >= 6) continue;
    const dir = expand(words.slice(1).findLast(w => !w.startsWith('-')) ?? '~');
    bases.push(isAbsolute(dir) ? dir : `${bases.at(-1)!}/${dir}`);
  }
  // `$HOME` and `$PWD` are the two variables whose value is known here.
  const known = command.replace(/\$(HOME\b|\{HOME\})/g, homedir()).replace(/\$(PWD\b|\{PWD\})/g, cwd);
  // Pieces of the text count as words too: `--file=/x`, `<x`, `$(cat x)`. A lone `/` among them is `s/a/b/`, not the root folder.
  const pieces = `${command} ${known}`.split(/[\s'"`$(){}<>|;&=,:\\]+/).filter(piece => !/^\/*$/.test(piece));
  const words = new Set([...commands.flat(), ...pieces]);
  words.delete('');
  return { commands, plain, opaque, bases, paths: [...new Set([...words].flatMap(w => wordPaths(w, bases)))] };
}

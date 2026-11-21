/** The class of power a shell command needs, from its words alone: nothing here asks the file system. */
import { basename, isAbsolute } from 'node:path';
import { ASSIGNMENT, read, type Simple } from './shell-words';

export type ShellClass = 'drover' | 'read' | 'commit' | 'exec';

export const list = (names: string): Set<string> => new Set(names.split(' '));
export const READ = list('ls cat head tail wc rg grep find tree stat file diff sort uniq cut jq pwd echo printf expr which basename dirname realpath true test [ date du df');
/** Their arguments are text or numbers, not paths. */
export const NOT_PATHS = list('echo printf expr true test [ pwd');
/** They list names and read no content. */
export const NAMES_ONLY = list('ls find tree stat du df basename dirname realpath which');
export const SHELLS = list('sh bash zsh dash ksh fish');
/** They run the text after `-c` or `-e` as a program. */
export const INTERPRETERS = list('python python2 python3 node deno bun perl ruby php osascript lua');
export const CD = list('cd pushd chdir');
/** The program a word names: its base name; zsh takes `=git` for the path of `git`. */
export const program = (word: string): string => basename(word).replace(/^=/, '');
export const REMOVERS = list('rm rmdir unlink shred truncate');
const GIT_READ = list('status diff log show blame rev-parse ls-files grep merge-base describe');
const GIT_VALUES = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source'];
/** Options of `git branch` and `git tag` that only list. */
const GIT_LIST = /^(-a|-r|-v|-vv|-l|-n\d*|--all|--remotes|--verbose|--list|--show-current|--column(=.*)?|--no-column|--color(=.*)?|--no-color|--sort=.*|--format=.*|--(no-)?(contains|merged)|--points-at|-i|--ignore-case)$/;
const GIT_LIST_MODE = /^(-l|--list|-n\d*|--(no-)?(contains|merged)|--points-at)$/;
/** Long options of the read commands that run a program or write a file. Any shortening of one counts, as the tools accept it. */
const RUNS_OR_WRITES = ['--pre', '--output', '--open-files-in-pager', '--ext-diff', '--compress-program', '--hostname-bin', '--compile', '--pager'];
export const FIND_ACTS = ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls', '-printf'];
/** Short options, alone or in a group, that write a file: `sort -o`, `tree -o` and `-R`, `file -C`. */
const SHORT_WRITES: Record<string, RegExp> = { sort: /^-[A-Za-z0-9]*o/, tree: /^-[A-Za-z0-9]*[oR]/, file: /^-[A-Za-z0-9]*C/ };
/** Not files: writing to them or reading from them touches nothing on disk. */
export const DEV = /^\/dev\/(null|zero|random|urandom|stdout|stderr|stdin|tty|fd\/\d+)$/;
/** A blob named by its hash, however it is dressed: what it holds cannot be told from the command. */
const HASH = /^[0-9a-f]{4,64}(\^\{[a-z]*\})?(\.{2,3}[0-9a-f]{4,64})?$/i;
/** Whether `word` is the long option `full` as git takes it: any shortening of it that is still long enough to be told apart, with or without a value. */
export const gitOption = (word: string, full: string): boolean => {
  const name = word.split('=')[0]!;
  return name.length >= 4 && full.startsWith(name);
};

/** `git [options] sub rest...`: its sub-command, behind the options that come first. `at`: where in `args` the sub-command stands. */
export function gitCall(args: string[]): { sub: string; at: number; rest: string[]; alias: boolean; dir: string | null; settings: string[]; plain: boolean } {
  let i = 0;
  let dir: string | null = null;
  let plain = true;
  const settings: string[] = [];
  while (i < args.length && args[i]!.startsWith('-')) {
    const o = args[i++]!;
    const eq = o.startsWith('--') ? o.indexOf('=') : -1;
    const value = eq > 0 ? o.slice(eq + 1) : GIT_VALUES.includes(o) ? args[i++] ?? '' : '';
    if (o === '-C') dir = dir === null || isAbsolute(value) ? value : `${dir}/${value}`;
    else if (o !== '--no-pager') plain = false;
    if (o === '-c' || o.startsWith('--config-env') || o.startsWith('--exec-path=')) settings.push(o.startsWith('--exec-path') ? 'alias.' : value);
  }
  // An alias made on the spot, or another folder of git programs: the sub-command is then not what it says.
  return { sub: args[i] ?? '', at: i, rest: args.slice(i + 1), alias: settings.some(s => /^alias\./i.test(s)), dir, settings, plain };
}

function runsOrWrites(word: string, git: boolean): boolean {
  if (git ? /^-[A-Za-z0-9]*O/.test(word) : word.startsWith('-O')) return true;
  const name = word.split('=')[0]!;
  if (git && name.startsWith('--pre')) return false; // `git log --pretty`: git has no `--pre`
  return name.length > 2 && name.startsWith('--') && RUNS_OR_WRITES.some(o => o.startsWith(name) || name.startsWith(o));
}

/** Whether `rg`, `grep` and the like go down into folders, by their options. */
export const deep = (args: string[]): boolean => args.some((w, at) => {
  if (/^-[A-Za-z]*[rR]/.test(w)) return true;
  // GNU programs take a long option, and the value of `--directories`, cut short as far as it stays unlike any other
  const [name = '', value] = w.startsWith('--') ? w.split('=') : w.startsWith('-d') ? ['--directories', w.length > 2 ? w.slice(2) : undefined] : [];
  if (name.length >= 5 && ('--recursive'.startsWith(name) || '--dereference-recursive'.startsWith(name))) return true;
  const how = value ?? args[at + 1] ?? '';
  return name.length >= 5 && '--directories'.startsWith(name) && how !== '' && 'recurse'.startsWith(how);
});
export const operands = (args: string[]): string[] => {
  const end = args.indexOf('--');
  return [...args.slice(0, end < 0 ? args.length : end).filter(w => !w.startsWith('-')), ...(end < 0 ? [] : args.slice(end + 1))];
};
/** `env`, `printenv`, `set`, `export`, `declare -x`, `jq -n env`, `ps e`: they print the environment. One name given to `printenv` is one variable, not the environment. */
export function dumpsEnv(name: string, args: string[]): boolean {
  if (name === 'printenv') return args.length !== 1 || args[0]!.startsWith('-');
  if (name === 'env') return args.every(w => w.startsWith('-') || ASSIGNMENT.test(w));
  if (name === 'set') return args.length === 0;
  if (name === 'export' || name === 'declare' || name === 'typeset') return operands(args).length === 0;
  if (name === 'ps') return args.some(w => /^[a-zA-Z]*e/.test(w) || /^-[a-zA-Z]*E/.test(w));
  return name === 'jq' && args.some(w => /\benv\b|\$ENV\b/.test(w));
}

/** `echo $NAME`: one variable printed, nothing else. */
export const loneVar = (s: Simple): boolean => s.words.length === 2 && s.words[0] === 'echo' && s.vars?.length === 1 && !s.subs && !s.redirected
  && s.assigns.length === 0 && s.fed === undefined && !s.vague?.[0] && !/[{}`]/.test(s.words[1]!)
  // `$HOME`, `$PWD`, `$TMPDIR` are known: the word then holds their value, and whatever is glued to it is text `echo` prints
  && ([`$${s.vars[0]}`, `\${${s.vars[0]}}`].includes(s.words[1]!) || (['HOME', 'PWD', 'TMPDIR'].includes(s.vars[0]!) && !s.vague?.[1]));

/**
 * The class of one simple command. `cd` counts as reading, and `git` as reading what the folder it
 * runs in holds: where that is, is for the caller to check. `harmless`: whether writing to this
 * target needs no power (the caller's own run directory).
 */
export function simpleClass(s: Simple, harmless: (target: string) => boolean = () => false): ShellClass {
  const [first = '', ...args] = s.words;
  const free = (target: string): boolean => DEV.test(target) || harmless(target);
  if (s.assigns.length || s.next === '&' || s.redirects.some(r => r.write && (r.vague || !free(r.target))) || s.vague?.[0]) return 'exec';
  if (loneVar(s)) return 'read';
  // text it is fed, with nothing in it for the shell to expand, changes nothing about what it is
  const odd = s.odd === true || s.fedVague === true;
  if (first === 'git') {
    const g = gitCall(args);
    const rest = g.rest;
    if (!g.plain || s.vague?.slice(1, g.at + 2).some(Boolean)) return 'exec';
    if (g.sub === 'add' || g.sub === 'commit') return 'commit';
    if (odd) return 'exec';
    if (g.sub === 'branch' || g.sub === 'tag') {
      const listing = rest.filter(w => w.startsWith('-')).every(w => GIT_LIST.test(w)) && (rest.every(w => w.startsWith('-')) || rest.some(w => GIT_LIST_MODE.test(w)));
      return listing ? 'read' : 'exec';
    }
    if (g.sub === 'remote') return rest.every(w => w === '-v' || w === '--verbose') ? 'read' : 'exec';
    if (g.sub === 'stash') return rest[0] === 'list' && !rest.some(w => runsOrWrites(w, true)) ? 'read' : 'exec';
    if (!GIT_READ.has(g.sub)) return 'exec';
    // A blob named by its hash, or the list of hashes: what it holds cannot be told from the command.
    if ((g.sub === 'show' || g.sub === 'diff') && rest.some(w => HASH.test(w))) return 'exec';
    if (['log', 'show', 'diff'].includes(g.sub) && rest.some(w => gitOption(w, '--raw') || gitOption(w, '--patch-with-raw') || gitOption(w, '--full-index'))) return 'exec';
    // the hashes of what is staged, and the files git does not track or ignores
    if (g.sub === 'ls-files' && rest.some(w => /^-[a-zA-Z]*[soi]/.test(w) || ['--stage', '--others', '--ignored', '--format'].some(o => gitOption(w, o)))) return 'exec';
    return args.some(w => runsOrWrites(w, true) || gitOption(w, '--pathspec-from-file')) ? 'exec' : 'read';
  }
  if (odd) return 'exec';
  if (CD.has(first)) return 'read';
  // It writes its operands and nothing else.
  if (first === 'tee') return operands(args).length > 0 && operands(args).every(free) && args.every(w => !w.startsWith('--')) ? 'read' : 'exec';
  // `sed -n 10,20p file`: lines printed, nothing else a script of digits, `,`, `$` and `p` can do.
  if (first === 'sed') return args[0] === '-n' && /^[0-9$]+(,[0-9$]+)?p$/.test(args[1] ?? '') && args.slice(2).every(w => !w.startsWith('-')) ? 'read' : 'exec';
  if (first === 'printenv') return dumpsEnv(first, args) ? 'exec' : 'read';
  // setting the clock; temp files where it is told
  if (first === 'date' && (args.some(w => /^(-s|--set)/.test(w)) || (args.some((w, at) => /^\d{8,}(\.\d\d)?$/.test(w) && args[at - 1] !== '-r') && !args.some(w => /^-[a-zA-Z]*j/.test(w))))) return 'exec';
  if (first === 'sort' && args.some(w => /^(-[a-zA-Z]*T|--temporary-directory)/.test(w))) return 'exec';
  // the files to read are named in a file; a file type made up on the spot is no name filter anybody can check
  if ((first === 'sort' || first === 'wc') && args.some(w => w.length >= 4 && '--files0-from'.startsWith(w.split('=')[0]!))) return 'exec';
  if (first === 'rg' && args.some(w => w.startsWith('--type-add') || w.startsWith('--type-clear'))) return 'exec';
  if (!READ.has(first) || dumpsEnv(first, args)) return 'exec';
  if (first === 'find' && args.some(w => FIND_ACTS.includes(w))) return 'exec';
  if (Object.hasOwn(SHORT_WRITES, first) && args.some(w => SHORT_WRITES[first]!.test(w))) return 'exec';
  // `uniq in out` writes `out`; a lone `-` is standard input and counts as the first
  if (first === 'uniq' && args.filter(w => w === '-' || !w.startsWith('-')).length > 1) return 'exec';
  return args.some(w => runsOrWrites(w, false)) ? 'exec' : 'read';
}

const ORDER: ShellClass[] = ['drover', 'read', 'commit', 'exec'];
/** A run's or a supervisor turn's own command, alone (the channel refuses a method its caller has none of: `propose`, `pause` or `restart` from a run). */
export const isDrover = (simples: Simple[], cli: string): boolean => simples.length === 1 && simples[0]!.words[0] === cli && !simples[0]!.odd
  && ['done', 'ask', 'propose', 'pause', 'restart'].includes(simples[0]!.words[1] ?? '') && !simples[0]!.assigns.length && !simples[0]!.redirected && simples[0]!.next === '';
/** The most demanding class among simple commands that follow one another. */
export const hardest = (simples: Simple[], harmless?: (target: string) => boolean): ShellClass =>
  ORDER[Math.max(1, ...simples.map(s => ORDER.indexOf(simpleClass(s, harmless))))]!;

/** The most demanding class among the command's simple commands. `cli` is the run's own `drover` command. */
export function classify(command: string, cli: string): ShellClass {
  const simples = read(command);
  if (!simples || simples.length === 0) return 'exec';
  return isDrover(simples, cli) ? 'drover' : hardest(simples);
}

/**
 * Reading a shell command line for the policy without running it: every simple command in it
 * (those inside `sh -c`, `$(...)`, `find -exec`, `xargs` included), every path it names, what it
 * writes and deletes, what it searches. What a word holds only when the command runs (a variable,
 * a substitution) is never guessed at: the word, and the command it belongs to, are marked.
 * The words are read in shell-words.ts, the class of power a command needs in shell-class.ts.
 */
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { elsewhere, inside, kindOf, lookups, MAX_LOOKUPS, Over, realPaths } from './actions';
import { braces, WILDCARD } from './glob';
import { CD, deep, DEV, dumpsEnv, gitCall, gitOption, INTERPRETERS, isDrover, list, loneVar, NAMES_ONLY, NOT_PATHS, operands, program, READ, REMOVERS, type ShellClass, SHELLS,
  simpleClass } from './shell-class';
import { ASSIGNMENT, everySimple, read, scan, type Simple } from './shell-words';

export { classify, gitCall, type ShellClass } from './shell-class';
export { read, type Simple, split } from './shell-words';

const KEYWORDS = list('if then else elif do while until ! time');
/** Wrappers whose options are known, so the command behind them is read as if they were not there. */
const TRANSPARENT = list('command builtin exec nohup nice timeout env');
const WRAPPER_VALUES: Record<string, string[]> = {
  env: ['-u', '--unset'], nice: ['-n', '--adjustment'], timeout: ['-s', '--signal', '-k', '--kill-after'], exec: ['-a'],
};
/** Programs that do not run their arguments as commands. Any other program may: each of its words is tried as one. */
const KNOWN = new Set([...READ, ...NOT_PATHS, ...SHELLS, ...INTERPRETERS, ...list('git cd pushd chdir popd rm rmdir unlink shred truncate mv cp rsync tee mkdir touch chmod'
  + ' chown ln tar sed awk npm pnpm yarn pytest pip pip3 uv cargo go make just tsc eslint prettier jest vitest docker'
  + ' curl wget sleep kill export unset source . alias set printenv declare typeset eval xargs ssh scp sftp nc telnet ps apply_patch applypatch')]);
const PACKAGE_RUNNERS = list('npm pnpm yarn bun');
/** Codex's patch program, when a patch is typed as a shell command. */
const PATCHES = list('apply_patch applypatch');
const RG_VALUES = /^(-[gtTABCmefjdMEr]|--(glob|iglob|type|type-not|type-add|regexp|file|max-count|max-depth|after-context|before-context|context|sort|sortr|threads|encoding|replace|max-columns|max-filesize|colors|engine|field-match-separator|field-context-separator|path-separator))$/;
const GREP_VALUES = /^(-[efABCmd]|--(regexp|file|after-context|before-context|context|max-count|max-depth|include|exclude|exclude-dir|exclude-from))$/;
const RUNS_TEXT = /^(-[a-zA-Z]*[ce]|--eval|--command|-p|--print|-E)$/;
/** A variable by whose name a secret is kept. */
export const SECRET_NAME = /SECRET|TOKEN|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH|^DATABASE_URL$|(_URL|_DSN|_SK|_PK)$/i;

export interface Target {
  path: string; remove: boolean;
  /** Everything inside `path`, which may itself stay. */
  within?: boolean;
  /** Of what is inside, only names matching this (`find -name`). */
  only?: string;
  /** Committed content is put back (`git restore x`, `git checkout -- x`): no change a human has not seen can come of it. */
  restores?: true;
  /** `path` is not where the written word leads by its spelling: a symbolic link on the way took it elsewhere. */
  through?: true;
}

/** A read of everything under `roots`. `all`: files git ignores are read too. `hidden`: so are dot files. `filter`: only names matching one of these. */
export interface Search { roots: string[]; all: boolean; hidden: boolean; filter?: string[] }

/** One simple command, the wrappers before it taken off; also one found inside another (`sh -c`, `find -exec`, `xargs`). */
export interface Command {
  /** Base name of the program it runs; `''` when that is not a literal word. */
  name: string;
  args: string[];
  /** As its words were written, for matching a project's `never_auto` entries. */
  text: string;
  /** Base names of the words that may be the program run: `name`, and every word of a program drover does not know. */
  heads: string[];
  /** It gets more than is written (behind `xargs`), or it is not known what it runs. */
  unknown: boolean;
  cls: ShellClass;
  /** Some word of it is not literal: a variable, a substitution. */
  vague: boolean;
  /** Its words that are not literal, as written. */
  vagueText: string;
  /** What it runs is whatever a variable or a substitution holds: `$X`, `eval "$X"`, `sh -c "$X"`, `source "$F"`. */
  runsUnknown: boolean;
  /** `git` whose sub-command, or something before it, is not literal. */
  vagueSub: boolean;
  /** The real path of everything a word of it may name. */
  named: string[];
  /** What the arguments of `echo`, `printf`, `test` would name were they paths: text to those programs, but a wildcard among them lists names. */
  mentioned: string[];
  /** A path of it under a second name for the disk or for another process's files (`/Volumes/...`, `/proc/...`): where it leads is not looked up. */
  elsewhere: string | null;
  /** Of `named`: what it is redirected to or from, and what `cp` copies from. */
  redirected: string[];
  copied: string[];
  /** What it writes or deletes, as far as its words tell. */
  writes: Target[];
  /** It deletes, and what is not known. */
  unknownTargets: boolean;
  /** It writes a relative path after a `cd` that could not be followed. */
  lostWrites: boolean;
  /** It goes down into the folders it is given. */
  descends: boolean;
  /** It lists names and reads no content. */
  namesOnly: boolean;
  /** It reads the content of what lies under these folders. */
  search: Search | null;
  /** The names it prints, for an `xargs` after it: those under these folders. */
  lists: Search | null;
  dumpsEnv: boolean;
  /** `echo $GITHUB_TOKEN`, `printenv AWS_SECRET_ACCESS_KEY`: one variable, and a secret by its name. */
  secretVar: boolean;
  /** Variables set for it, on the line or through `env`. */
  env: string[];
  /** Where its relative paths are taken from. */
  bases: string[];
  /** The here-document or here-string it is given. `fedVague`: the shell expands variables and substitutions in it. */
  fed?: string;
  fedVague?: true;
  /** Its standard input is no terminal: it is redirected from a file or a descriptor, piped into, or inside a group that is. */
  fedFile?: true;
}

export interface Parsed {
  cls: ShellClass;
  /** The run's own `drover` command stands somewhere in it as a word. */
  cliUsed: boolean;
  /** Every simple command found. For the `drover` command: its one command, nothing resolved. */
  commands: Command[];
  /** Some word, on the line or in a script inside it, is not literal. */
  opaque: boolean;
  /** The line itself is more than plain commands: a variable, a substitution, a group, a here-document, an open quote. */
  unread: boolean;
  /** It holds a here-document, or is redirected to a file. */
  writesFile: boolean;
  /** Why it cannot be judged at all (too many words, a word that cannot be resolved), or null. */
  over: string | null;
  /** Real folders the top-level `cd`s and `git -C` lead to. */
  cds: string[];
  /** Real folders the top-level `git` commands run in. */
  gitDirs: string[];
  /** Text given to a program that may run it (`python3 -c`, a here-document), which could not be read as a command. */
  loose: string[];
}

/** Whether `word` is a refspec whose destination is a pattern that takes in `refs/drover/`: cut at its `*`, it is where that name starts (`refs/*`, `refs/d*`, `refs/drove*`). */
const reachesKept = (word: string): boolean => {
  const to = word.slice(word.lastIndexOf(':') + 1);
  const at = word.includes(':') ? to.indexOf('*') : -1;
  return at >= 0 && 'refs/drover/'.startsWith(to.slice(0, at)); // a `*` alone too: it takes every ref in
};

/**
 * The words of a git command that can be a refspec: every argument of `fetch`, `push`, `pull`, `remote` and `config`, and the value
 * that follows a `-c`. No other sub-command takes one: `git log --format='%h:*'` or `git show HEAD:*` hold a colon and a star, and no ref.
 * Where git stands behind another program its sub-command is not known: any of those words among the arguments counts.
 */
const REFSPEC_SUBS = ['fetch', 'push', 'pull', 'remote', 'config', 'send-pack', 'fetch-pack'];
const refspecWords = (c: { name: string; unknown?: boolean; args: string[] }): string[] => {
  const known = c.name === 'git' && !c.unknown;
  if (known ? REFSPEC_SUBS.includes(gitCall(c.args).sub ?? '') : c.args.some(w => REFSPEC_SUBS.includes(w))) return c.args;
  return c.args.filter((_, i) => c.args[i - 1] === '-c');
};

/** What an agent is told of a command `keptRefs` finds, after the hook's `drover: `: denied outright, with no ask a human could approve. */
export const KEPT_REFS_DENIED = "refs/drover/ is drover's own record; the action is denied.";

/**
 * Whether a command of the line could write the refs of the rounds drover kept, which are the daemon's to write, or names them at all:
 * - git's own plumbing for refs and objects, `update-ref` and `fast-import`, wherever it runs (behind a `-C`, in `sh -c`, behind `xargs`);
 * - any word that holds `refs/drover`, the folder under `.git` and a ref of exactly that name (which would block the namespace) included;
 * - a git refspec whose destination is a pattern that takes `refs/drover/` in (`refs/heads/*:refs/*`, `+refs/*:refs/*`, `x*:refs/drove*`);
 * - anything but a read that names a `packed-refs` file of a git directory, where a packed ref could be taken away.
 * No agent has a use for any of them. A git call whose sub-command cannot be told is not found here: it stays the never-auto `push`
 * ask (never.ts `gitRule`).
 */
export const keptRefs = (parsed: Parsed): boolean => parsed.commands.some(c => {
  const git = c.name === 'git' || c.heads.includes('git');
  const plumbing = (sub: string): boolean => (c.name === 'git' && !c.unknown ? gitCall(c.args).sub === sub : git && c.args.includes(sub));
  return [c.text, ...c.args].some(w => w.includes('refs/drover')) || plumbing('update-ref') || plumbing('fast-import')
    || (git && refspecWords(c).some(reachesKept))
    || (c.cls !== 'read' && [...c.named, ...c.args].some(w => /(^|\/)\.git\/packed-refs$/.test(w)));
});

export const MAX_WORDS = 256;
/** The parts of all the paths one command names, added up. */
const MAX_PARTS = 4000;
/** Words with a wildcard in them, in one command line. */
const MAX_WILD = 32;
/** The patterns those words come to once their brace lists are written out. */
const MAX_PATTERNS = 64;
const MAX_CDS = 5;
const MAX_SCRIPTS = 4;
const ORDER: ShellClass[] = ['drover', 'read', 'commit', 'exec'];

const expand = (word: string): string => {
  if (word === '~' || word.startsWith('~/')) return homedir() + word.slice(1);
  return word.startsWith('~') ? join(dirname(homedir()), word.slice(1)) : word;
};

/** Every way a word may name a path: itself, each item of a brace list, the parts around `=`, `:` and `,`, what is glued to option letters, `~` expanded. */
function forms(word: string): string[] {
  const out = new Set<string>();
  const add = (w: string) => {
    if (w === '' || DEV.test(w) || (w !== word && /^\/+\[?$/.test(w))) return; // a lone `/` cut out of `s/a/b/`, `-d/` or `http://[::1]` is not the root folder
    out.add(w);
    if (w.startsWith('~')) out.add(expand(w)).add(w.replace(/^~\+(\/|$)/, './'));
    if (w.includes('@')) add(w.slice(w.indexOf('@') + 1)); // `curl -d @file`, `-F x=@file`, `--data-urlencode x@file`
  };
  for (const each of new Set([word, ...(word.includes('{') ? braces(word) ?? [] : [])])) {
    add(each);
    for (const piece of each.split(/[=:,]/)) add(piece);
  }
  if (/^-[^-]/.test(word)) for (let i = 2; i < word.length; i++) add(word.slice(i)); // `-bf/path`, `-f.env`, `-I../x`
  return [...out];
}

/** Reads a command line for the policy. `cli`: the run's `drover` command. `cwd`: the real folder the command runs in. `runDir`: the run's own directory. */
export function parse(command: string, cli: string, cwd: string, runDir?: string): Parsed {
  return lookups([cwd, ...(runDir === undefined ? [] : [runDir])], () => {
    const out: Parsed = { cls: 'exec', cliUsed: false, commands: [], opaque: false, unread: false, writesFile: false, over: null, cds: [], gitDirs: [], loose: [] };
    try {
      parseInto(out, command, cli, cwd, runDir);
    } catch (e) {
      if (!(e instanceof Over)) throw e;
      out.over ??= 'it names too many things';
    }
    return out;
  });
}

function parseInto(out: Parsed, command: string, cli: string, cwd: string, runDir: string | undefined): void {
  let planned = 0;
  let parts = 0;
  // a group or a sub-shell on the line, and a redirect of standard input somewhere on it: which commands that redirect feeds is not followed
  let grouped = false;
  let stdinSomewhere = false;
  const wild = new Set<string>();
  let cds = 0;
  let hardest = 0;
  // `~` is the home folder wherever a path is resolved
  const resolve = (written: string, bases: string[]): string[] => {
    const found: string[] = [];
    const form = expand(written);
    for (const base of isAbsolute(form) ? ['/'] : bases) {
      if (out.over) return found;
      try {
        found.push(...realPaths(base, form));
      } catch (e) {
        out.over = e instanceof Over ? 'it names too many things' : `drover cannot tell where ${form.slice(0, 60)} leads`;
      }
    }
    return found;
  };
  /** The places words may name. What it would cost to look them all up is counted first: over the limit, none is looked up. */
  const paths = (words: string[], bases: string[]): string[] => {
    if (words.some(w => (w.length > 256 && /^-[^-]/.test(w)) || (w.includes('{') && w.includes(',') && w.includes('}') && !braces(w)))) out.over ??= 'a word of it is too long';
    if (out.over) return [];
    const all = [...new Set(words.flatMap(forms))];
    if ((planned += all.length * Math.max(1, bases.length)) > MAX_LOOKUPS) out.over ??= 'it names too many things';
    // every part of every path is matched against the lists: that work is bounded too
    for (const f of all) parts += f.split('/').length * Math.max(1, bases.length);
    if (parts > MAX_PARTS) out.over ??= 'it names too many things';
    if (out.over) return [];
    return [...new Set(all.flatMap(f => resolve(f, bases)))];
  };
  const blank = (name: string, args: string[], bases: string[]): Command => ({
    name, args, text: [name, ...args].join(' '), heads: [name], unknown: false, cls: 'exec', vague: false, vagueText: '', runsUnknown: false, vagueSub: false,
    named: [], mentioned: [], elsewhere: null, redirected: [], copied: [], writes: [], unknownTargets: false, lostWrites: false, descends: false, namesOnly: false, search: null, lists: null,
    dumpsEnv: false, secretVar: false, env: [], bases,
  });
  /** The literal pieces of words that are not literal, for the path rules. */
  const pieces = (words: string[]): string[] => [...new Set(words.join(' ').split(/[\s'"`$(){}<>|;&=,:\\]+/))].filter(piece => piece !== '' && !/^\/+$/.test(piece)).slice(0, MAX_WORDS);
  const inRun = (target: string, bases: string[]): boolean => {
    if (runDir === undefined || WILDCARD.test(target) || target.startsWith('~')) return false;
    const to = resolve(target, bases);
    return to.length > 0 && to.every(q => q !== runDir && inside(runDir, q));
  };
  const script = (text: string, bases: string[], lost: boolean, depth: number) => {
    if (depth >= MAX_SCRIPTS) out.over ??= 'it nests commands too deep';
    else run(scan(text, vars).simples, bases, lost, depth + 1);
  };

  /**
   * One simple command. `words` after any assignment, `vagues` which of them are not literal.
   * `lost`: where it runs is not known. `feeder`: the command piped into it. `given`: what `{}` stands for when `find` runs it.
   */
  const build = (s: Simple | null, words: string[], vagues: boolean[], from: string[], lost: boolean, depth: number, cls: ShellClass, feeder?: Command, given?: string[]): Command => {
    if (out.commands.length >= MAX_WORDS) out.over ??= 'it is too long';
    let bases = from;
    let i = 0;
    let unknown = false;
    let wrapper = '';
    let splitAgain: string | null = null;
    const set = [...(s?.assigns ?? [])];
    for (; !vagues[i];) {
      const w = program(words[i] ?? '');
      if (KEYWORDS.has(words[i] ?? '')) {
        i++;
        continue;
      }
      if (!TRANSPARENT.has(w)) break;
      wrapper = w;
      let waited = w !== 'timeout';
      for (i++; i < words.length && !vagues[i]; i++) {
        const o = words[i]!;
        if (w === 'env' && ASSIGNMENT.test(o)) {
          set.push(o);
          continue;
        }
        if (!o.startsWith('-')) {
          if (waited) break;
          waited = true; // the time `timeout` is given
        } else if (w === 'env' && (o === '-C' || o === '--chdir' || o.startsWith('--chdir='))) {
          const dir = expand(o.includes('=') ? o.slice(o.indexOf('=') + 1) : words[++i] ?? '');
          bases = bases.map(b => (isAbsolute(dir) ? dir : `${b}/${dir}`));
        } else if (w === 'env' && /^(-S|--split-string)/.test(o)) {
          // the rest is one string that `env` splits into a command of its own
          const glued = o.includes('=') ? o.slice(o.indexOf('=') + 1) : o.startsWith('-S') && o.length > 2 ? o.slice(2) : null;
          unknown = true;
          splitAgain = vagues.slice(i).some(Boolean) ? '' : [...(glued === null ? [] : [glued]), ...words.slice(i + 1)].join(' ');
          i = words.length;
          break;
        } else if (WRAPPER_VALUES[w]?.includes(o)) {
          i++;
        }
      }
      if (splitAgain !== null) break;
    }
    const nameVague = vagues[i] === true;
    const name = nameVague ? '' : program(words[i] ?? '') || (wrapper === 'env' ? 'env' : ''); // `env` with no command prints the environment
    if (/[*?[]/.test(name) && name !== '[') out.over ??= 'the program it runs is a wildcard';
    const args = words.slice(i + 1);
    const av = vagues.slice(i + 1).map(Boolean);
    const literal = args.filter((_, k) => !av[k]);
    const c = blank(name, args, bases);
    const quoted: string[] = [];
    c.text = words.join(' ');
    c.cls = cls;
    if (s) hardest = Math.max(hardest, ORDER.indexOf(cls));
    c.vague = vagues.some(Boolean) || s?.vagueAssign === true || (s?.redirects.some(r => r.vague) ?? false);
    c.runsUnknown = nameVague || splitAgain === '';
    const strange = unknown || nameVague || (name !== '' && !KNOWN.has(name));
    c.env = set;
    c.heads = strange ? words.slice(i).filter((w, k) => !vagues[i + k] && !w.startsWith('-')).map(program) : [name];
    if (PACKAGE_RUNNERS.has(name)) c.heads.push(...(['exec', 'x', 'dlx'].includes(args[0] ?? '') ? literal : literal.slice(0, 1)).map(program));
    c.dumpsEnv = splitAgain === null && dumpsEnv(name, args);
    c.secretVar = (name === 'echo' || name === 'printf' || name === 'printenv') && [...(s?.vars ?? []), ...(name === 'printenv' ? literal : [])].some(v => SECRET_NAME.test(v));
    c.namesOnly = NAMES_ONLY.has(name) || NOT_PATHS.has(name);
    if (s?.fed !== undefined) c.fed = s.fed;
    if (s?.fedVague) c.fedVague = true;
    if (s?.stdin || feeder !== undefined || (grouped && stdinSomewhere)) c.fedFile = true;
    const git = name === 'git' ? gitCall(args) : null;
    if (git) c.vagueSub = av.slice(0, git.at + 1).some(Boolean);
    if (git?.dir != null) {
      const dir = expand(git.dir);
      bases = c.bases = bases.map(b => (isAbsolute(dir) ? dir : `${b}/${dir}`));
    }
    // what git does is what the folder it runs in tells it to: its config names programs
    if (git && depth === 0) out.gitDirs.push(...(lost ? ['/'] : bases.flatMap(b => resolve(b, ['/']))));
    /** What a program runs when handed these words as its command. */
    const runs = (text: string[], vague: boolean) => {
      if (vague) c.runsUnknown = true;
      else if (text.length) script(text.join(' '), bases, lost, depth);
    };
    if (splitAgain) script(splitAgain, bases, lost, depth);

    // `~` is the home folder unless it was quoted, which is not known here: both are judged.
    const target = (word: string, vague: boolean, remove: boolean, within?: boolean): Target[] => {
      if (vague || (lost && !isAbsolute(expand(word)))) {
        // where it lands is not known: a deletion asks, a write after a `cd` nobody can follow asks, a write to `$X` is the sandbox's to stop
        if (remove) c.unknownTargets = true;
        else if (!vague) c.lostWrites = true;
        return [];
      }
      if (DEV.test(word)) return [];
      // where each spelling leads with no link followed: a real path that is none of them came through a link
      const spelled = (w: string): string[] => (isAbsolute(expand(w)) ? ['/'] : bases).map(b => join(b, expand(w)).replace(/(.)\/+$/, '$1'));
      return [...new Set([word, expand(word)])].flatMap(w => resolve(w, bases).map(path => ({ path, via: spelled(w).includes(path) })))
        .map(({ path, via }) => ({ path, remove, ...(within ? { within } : {}), ...(via ? {} : { through: true as const }) }));
    };
    const end = args.indexOf('--');
    const ops = args.map((w, k) => ({ w, v: av[k]!, k })).filter(o => (end >= 0 && o.k >= end ? o.k > end : o.v || !o.w.startsWith('-')));
    c.writes = (s?.redirects ?? []).filter(r => r.write).flatMap(r => target(r.target, r.vague === true, false));
    if (REMOVERS.has(name)) {
      c.writes.push(...ops.flatMap(o => (given && o.w === '{}' ? given.flatMap(g => target(g, false, true, true)) : target(o.w, o.v, true))));
      if (ops.some(o => o.w === '{}') && !given) c.unknownTargets = true;
    } else if (name === 'mv' || name === 'cp' || name === 'rsync' || name === 'tee' || name === 'ln' || name === 'install') {
      const into = args.find(w => /^(-t|--target-directory)/.test(w)) !== undefined;
      const wipes = name === 'rsync' && args.some(w => /^--(del|remove-source)/.test(w));
      ops.forEach((o, at) => {
        const dest = name === 'tee' || into || at === ops.length - 1;
        if (name === 'mv' && (!dest || into)) c.writes.push(...target(o.w, o.v, true));
        if (name === 'cp' && !dest && !o.v) c.copied.push(...resolve(expand(o.w), bases));
        if (!dest) return;
        // into a folder that is there: what is written is the file of that name in it
        const sources = name === 'tee' || wipes ? [] : ops.filter((x, k) => !x.v && (into || k < at)).map(x => basename(x.w));
        c.writes.push(...target(o.w, o.v, wipes, wipes).flatMap(t => (sources.length && kindOf(t.path) === 'dir' ? sources.map(file => ({ path: join(t.path, file), remove: false })) : [t])));
      });
    } else if (name === 'uniq') {
      // its second file is its output; a lone `-` is standard input and counts as the first
      c.writes.push(...args.map((w, k) => ({ w, v: av[k]! })).filter(o => o.w === '-' || o.v || !o.w.startsWith('-')).slice(1).flatMap(o => target(o.w, o.v, false)));
    } else if (name === 'sort' || name === 'tree') {
      args.forEach((w, at) => {
        if (/^-[A-Za-z0-9]*o$/.test(w) || w === '--output') c.writes.push(...target(args[at + 1] ?? '', av[at + 1] === true, false));
        else if (w.startsWith('--output=')) c.writes.push(...target(w.slice(9), av[at]!, false));
      });
    } else if (name === 'dd') {
      c.writes.push(...args.flatMap((w, at) => (w.startsWith('of=') ? target(w.slice(3), av[at]!, false) : [])));
    } else if (git && !c.vagueSub && (git.sub === 'rm' || git.sub === 'mv')) {
      const moved = ops.filter(o => o.k > git.at);
      c.writes.push(...moved.flatMap((o, at) => target(o.w, o.v, git.sub === 'rm' || at < moved.length - 1)));
    } else if (git && !c.vagueSub && (git.sub === 'restore' || git.sub === 'checkout')) {
      // Paths it puts back are writes of them. `restore --staged` alone touches the index only.
      const index = git.sub === 'restore' && git.rest.some(w => w === '--staged' || /^-[a-zA-Z]*S/.test(w)) && !git.rest.some(w => w === '--worktree' || /^-[a-zA-Z]*W/.test(w));
      const dashes = git.rest.indexOf('--');
      const rv = av.slice(git.at + 1);
      const named = git.rest.map((w, k) => ({ w, v: rv[k]! })).filter((o, at) => (dashes >= 0 ? at > dashes : (o.v || !o.w.startsWith('-')) && !['-s', '--source'].includes(git.rest[at - 1] ?? '')));
      // `git checkout x` without `--`: a branch, unless there is such a path
      const put = git.sub === 'restore' || dashes >= 0 ? named : named.filter(o => !o.v && (o.w === '.' || resolve(o.w, bases).some(q => kindOf(q) !== null)));
      // From the index or HEAD it is what was committed; from another revision (`--source=<rev>`, `git checkout <rev> -- x`) it is other content.
      const sources = git.rest.flatMap((w, at) => (/^-s./.test(w) ? [w.slice(2)] : w !== '-s' && !gitOption(w, '--source') ? [] : w.includes('=') ? [w.slice(w.indexOf('=') + 1)] : [git.rest[at + 1] ?? '']));
      // paths read from a file are paths nobody sees here: the whole worktree, and not known to be what was committed
      const unseen = git.rest.some(w => gitOption(w, '--pathspec-from-file'));
      if (unseen) put.splice(0, put.length, { w: '.', v: false });
      const revs = git.sub === 'restore' ? sources : git.rest.filter((w, at) => (dashes >= 0 ? at < dashes : !put.some(o => o.w === w)) && (rv[at] || !w.startsWith('-')));
      const committed = !unseen && !rv.some(Boolean) && revs.every(r => r === 'HEAD');
      if (!index) c.writes.push(...put.flatMap(o => target(o.w, o.v, false, true)).map(t => (committed ? { ...t, restores: true as const } : t)));
    }
    // A deleting program somewhere behind a program that is not known to pass its words on unchanged.
    const reads = REMOVERS.has(name) || git || c.cls === 'read' || NOT_PATHS.has(name) || SHELLS.has(name) || ['find', 'xargs', 'eval'].includes(name);
    if (!reads && literal.some(w => REMOVERS.has(basename(w)))) c.unknownTargets = true;

    if (git && !c.vagueSub) {
      // sub-commands that run a command they are given
      const r = git.rest;
      const rv = av.slice(git.at + 1);
      const after = (word: string): [string[], boolean] => {
        const at = r.indexOf(word);
        const k = at < 0 ? r.length : at + 1 + r.slice(at + 1).findIndex((w, j) => rv[at + 1 + j] || !w.startsWith('-'));
        return at < 0 || k <= at ? [[], false] : [r.slice(k), rv.slice(k).some(Boolean)];
      };
      if (git.sub === 'submodule') runs(...after('foreach'));
      if (git.sub === 'bisect') runs(...after('run'));
      if (git.sub === 'rebase' || git.sub === 'filter-branch') {
        r.forEach((w, at) => {
          if (rv[at]) return;
          if (w.startsWith('--') && w.includes('=') && gitOption(w, '--exec')) runs([w.slice(w.indexOf('=') + 1)], false);
          else if (w === '-x' || gitOption(w, '--exec') || (git.sub === 'filter-branch' && /^--[a-z-]+-filter$/.test(w))) runs([r[at + 1] ?? ''], rv[at + 1] === true);
          else if (/^-x./.test(w)) runs([w.slice(2)], false);
        });
      }
    }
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
      const somewhere = av.some(Boolean); // a folder or a test that is not literal: what it finds is not known
      if (args.includes('-delete')) {
        if (somewhere) c.unknownTargets = true;
        else c.writes.push(...roots.flatMap(r => target(r, false, true, true)).map(narrowed));
      }
      const found: Search = { roots: somewhere ? resolve('/', bases) : roots.flatMap(r => resolve(r, bases)), all: true, hidden: true, ...(only === undefined ? {} : { filter: [only] }) };
      c.lists = found;
      for (let at = 0; at < args.length; at++) {
        if (!['-exec', '-execdir', '-ok', '-okdir'].includes(args[at]!)) continue;
        const stop = args.findIndex((w, j) => j > at && (w === ';' || w === '+'));
        const till = stop < 0 ? args.length : stop;
        const inner = args.slice(at + 1, till);
        const ran = build(null, inner, av.slice(at + 1, till), bases, lost, depth + 1, 'exec', undefined, somewhere ? undefined : roots);
        ran.writes = ran.writes.map(t => (t.within ? narrowed(t) : t));
        // Any program but one that deletes or only lists is taken to read what it is handed.
        if (!REMOVERS.has(ran.name) && !ran.namesOnly && inner.includes('{}')) ran.search = found;
        at = till;
      }
    } else if (name === 'ls') {
      c.lists = { roots: (operands(literal).length ? operands(literal) : ['.']).flatMap(r => resolve(r, bases)), all: true, hidden: true };
    } else if (name === 'xargs') {
      let at = 0;
      while (at < args.length && !av[at] && args[at]!.startsWith('-')) at += /^-[InPLsdEaJR]$/.test(args[at]!) ? 2 : 1;
      const inner = args.slice(at);
      const ran = build(null, inner, av.slice(at), bases, lost, depth + 1, 'exec');
      ran.unknown = true;
      // What it is handed stands where `-I` says, or at the end of the command. Known when an `echo` hands it over.
      const holder = args.slice(0, at).map((w, k) => (w === '-I' ? args[k + 1] : /^-I(.+)$/.exec(w)?.[1])).find(w => w !== undefined);
      const placed = holder !== undefined && inner.some(w => w.includes(holder));
      const handed = feeder && (feeder.name === 'echo' || feeder.name === 'printf') && !feeder.vague ? feeder.args : null;
      if (REMOVERS.has(ran.name)) ran.unknownTargets = true;
      else if (handed) build(null, placed ? inner.map(w => w.replaceAll(holder!, handed.join(' '))) : [...inner, ...handed], [], bases, lost, depth + 1, 'exec');
      else if ((SHELLS.has(ran.name) || ran.name === 'eval') && (placed || /^-[a-zA-Z]*c$/.test(inner.at(-1) ?? ''))) ran.runsUnknown = true; // its script is what it is handed
      // it reads the files whose names it is handed: those a `find` or `ls` before it prints, those git or rg know of
      else if (!ran.namesOnly && ran.name !== '' && feeder?.lists) ran.search = feeder.lists;
    } else if (name === 'eval') {
      runs(args, av.some(Boolean));
    } else if (name === 'source' || name === '.') {
      if (av.some(Boolean)) c.runsUnknown = true;
    } else if (SHELLS.has(name)) {
      const flag = args.findIndex((w, k) => !av[k] && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
      let at = flag + 1;
      // options that stand between `-c` and the script, or before a script file
      while (at < args.length && !av[at] && /^[-+]/.test(args[at]!)) at += /^[-+][oO]$/.test(args[at]!) ? 2 : 1;
      if (flag >= 0) runs([args[at] ?? ''], av[at] === true);
      else if (av[at]) c.runsUnknown = true; // `bash "$F"`, `bash <(...)`
      else if (at >= args.length) {
        // it reads its commands from what it is fed
        if (c.fed !== undefined) script(c.fed, bases, lost, depth);
        else if (feeder?.fed !== undefined) script(feeder.fed, bases, lost, depth);
        else if (feeder && (feeder.name === 'echo' || feeder.name === 'printf')) runs(feeder.args, feeder.vague);
      }
    } else if (name !== 'git' && name !== '' && !READ.has(name) && !NOT_PATHS.has(name) && c.cls !== 'read' && !PATCHES.has(name)) {
      if (INTERPRETERS.has(name) && args.some((w, k) => !av[k] && RUNS_TEXT.test(w) && av[k + 1])) c.runsUnknown = true;
      // Quoted text given to a program that may run it: read as a command when it can be, else kept for the word rules.
      for (const w of literal.filter(a => /[\s;|&'"()$`<>]/.test(a))) {
        const simples = depth < MAX_SCRIPTS ? read(w) : null;
        if (simples) run(simples, bases, lost, depth + 1);
        else quoted.push(w);
      }
      out.loose.push(...quoted);
      if (c.fed !== undefined && INTERPRETERS.has(name)) out.loose.push(c.fed);
    }
    // a here-document in which the shell runs substitutions, written to a file or handed to a program that is no shell
    if (s?.fedVague && !SHELLS.has(name) && !INTERPRETERS.has(name)) out.loose.push(s.fed!);

    c.descends = (name === 'find' || name === 'rg' || name === 'tree' || name === 'du' || name === 'tar' || name === 'rsync')
      || (['grep', 'ls', 'cp', 'rm', 'chmod', 'chown', 'chgrp', 'diff'].includes(name) && deep(args));
    // `diff` of folders reads the files in them, with `-r` or without (`-N` prints those only one side has); so does `git diff --no-index`
    const outside = git?.sub === 'diff' && git.rest.some(w => gitOption(w, '--no-index'));
    const folders = name === 'diff' && (deep(args) || operands(literal).some(w => resolve(w, bases).some(q => kindOf(q) === 'dir')));
    if (name === 'rg' && args.some(w => w === '--files' || w === '--type-list')) {
      c.namesOnly = true; // names, no content
    } else if (name === 'rg' || (name === 'grep' && deep(args)) || folders || outside || git?.sub === 'grep') {
      // The first operand is what is searched for, unless an option gives it; one that is no file means the current folder is searched.
      // an option's value standing after it (`-g '*.ts'`, `-A 3`) is not a place to search
      const valued = name === 'rg' ? RG_VALUES : GREP_VALUES;
      const own = git ? git.rest : args;
      const all = operands(own.filter((w, at) => !valued.test(own[at - 1] ?? '')));
      const where = args.some(w => /^(-e|-f|--regexp|--file)/.test(w)) || name === 'diff' || outside ? all : all.slice(1);
      const found = where.flatMap(w => resolve(w, bases));
      // a name filter: `rg -g '*.ts'`, `grep --include='*.ts'`. One that only shuts names out narrows nothing here, and neither does a
      // ripgrep type (`-t ts`): which names a type takes in is ripgrep's own table.
      const value = (w: string, at: number, short: string, long: string): string | null => (w === short || w === long ? own[at + 1] ?? '' : w.startsWith(`${long}=`) ? w.slice(long.length + 1)
        : short.length === 2 && w.startsWith(short) && w.length > 2 ? w.slice(2) : null); // `-tts`, `-g*.ts`: glued to the letter
      // what follows `--` in `git grep` are the files to look in: a wildcard there is a name filter
      const specs = git && own.includes('--') ? own.slice(own.indexOf('--') + 1).filter(w => WILDCARD.test(w)) : [];
      const filter = own.flatMap((w, at) => {
        const glob = name === 'rg' ? value(w, at, '-g', '--glob') ?? value(w, at, '-g', '--iglob') : name === 'grep' ? value(w, at, '--include', '--include') : null;
        return glob === null || glob.startsWith('!') ? [] : [glob];
      }).concat(specs);
      // ripgrep leaves out what git ignores, and dot files, unless told otherwise or given a glob, which overrides both. `git grep` reads tracked
      // files only, unless told to look at the rest (`--no-index`, `--untracked`, `--no-exclude-standard`).
      const rgAll = args.some(w => /^-[a-zA-Z.]*u/.test(w) || /^--(unrestricted|no-ignore|files-from)/.test(w));
      const rgHidden = rgAll || args.some(w => /^-[a-zA-Z]*\./.test(w) || w === '--hidden');
      const untracked = outside || (git?.sub === 'grep' && git.rest.some(w => ['--no-index', '--untracked', '--no-exclude-standard'].some(o => gitOption(w, o))));
      const narrowed = git ? specs.length > 0 : filter.length > 0;
      c.search = { roots: found.length && found.every(q => kindOf(q) !== null) ? found : [...found, ...resolve('.', bases)], all: name === 'rg' ? rgAll || narrowed : git ? untracked : true,
        hidden: name !== 'rg' || rgHidden || narrowed, ...(filter.length ? { filter } : {}) };
    } else if (name === 'tar' && /^-?[a-zA-Z]*c|^--create$/.test(args[0] ?? '')) {
      // packing a folder up reads all of it
      c.search = { roots: operands(literal).flatMap(w => resolve(w, bases)), all: true, hidden: true };
    }
    const vagueWords = [...words.filter((_, k) => vagues[k]), ...(s?.redirects ?? []).filter(r => r.vague).map(r => r.target), ...(s?.vagueAssign ? s.assigns : [])];
    c.vagueText = NOT_PATHS.has(name) ? '' : vagueWords.join(' ');
    const plain = words.filter((w, k) => !vagues[k] && !(given && w === '{}'));
    // the arguments of `echo` and its like are text, and those of `apply_patch` a patch, which is judged as one
    c.named = NOT_PATHS.has(name) || PATCHES.has(name) ? paths(plain.slice(0, i + 1), bases) : paths([...plain, ...pieces(vagueWords)], bases);
    c.named.push(...paths(quoted.flatMap(q => pieces([q])), bases));
    if (NOT_PATHS.has(name)) c.mentioned = paths(plain.slice(i + 1).filter(w => w.length < 1024), bases);
    c.elsewhere = [...c.named, ...c.mentioned].find(elsewhere) ?? null;
    if (s) {
      c.redirected = paths(s.redirects.filter(r => !r.vague).map(r => r.target), bases);
      c.named.push(...c.redirected, ...paths(s.vagueAssign ? [] : s.assigns.map(a => a.slice(a.indexOf('=') + 1)), bases));
    }
    out.commands.push(c);
    for (const inner of s?.subs ?? []) run(inner, bases, lost, depth + 1);
    return c;
  };

  /** The commands of one line or script, in order, `cd` followed. */
  function run(simples: Simple[], from: string[], wasLost: boolean, depth: number): void {
    let bases = from;
    let lost = wasLost;
    let last: Command | undefined;
    const been = new Set(from);
    if (depth > 2 * MAX_SCRIPTS) out.over ??= 'it nests commands too deep';
    if (simples.reduce((n, s) => n + s.words.length, 0) > MAX_WORDS) out.over ??= 'it is too long';
    // each wildcard is matched against folder listings and against the known secret files: bounded, and said before any of that work
    for (const s of simples) for (const w of s.words) if (WILDCARD.test(w) && w !== '[' && w !== '{}') wild.add(w);
    // the alternatives of a brace list are patterns each: counted before any is matched
    let patterns = 0;
    for (const w of wild) patterns += w.includes('{') ? braces(w)?.length ?? MAX_PATTERNS + 1 : 1;
    if (wild.size > MAX_WILD || patterns > MAX_PATTERNS) out.over ??= 'it has too many wildcard words: name the files, or use fewer patterns';
    simples.forEach((s, k) => {
      if (out.over) return;
      if (s.words.includes(cli)) out.cliUsed = true;
      const here = bases;
      const cls = simpleClass(s, t => inRun(t, here));
      const c = last = build(s, s.words, s.vague ?? [], bases, lost, depth, cls, simples[k - 1]?.next === '|' ? last : undefined);
      // zsh may take a folder's name alone as a `cd` to it
      const alone = !c.vague && !CD.has(c.name) && c.name !== 'popd' && s.words.length === 1 && c.bases.some(b => resolve(s.words[0]!, [b]).some(q => kindOf(q) === 'dir'));
      if ((!CD.has(c.name) && c.name !== 'popd' && !alone) || s.next === '|' || s.next === '&' || simples[k - 1]?.next === '|') return;
      if (++cds > MAX_CDS) out.over ??= 'it changes folder too many times';
      if (c.vague) {
        lost = true; // nobody can follow it: what is relative after it is somewhere unknown
        return;
      }
      const dir = alone ? s.words[0]! : expand(operands(c.args).at(-1) ?? '~');
      // Back to an earlier folder (`cd -`, `popd`): any of those it has been in.
      const back = c.name === 'popd' || dir === '-' || dir.startsWith('~-');
      const led = back ? [...been] : c.bases.map(b => (isAbsolute(dir) ? dir : `${b}/${dir}`));
      if (!back && isAbsolute(dir)) lost = false;
      if (depth === 0 && !alone && c.name !== 'popd') out.cds.push(...(back ? [...been] : [dir]).flatMap(d => resolve(d, c.bases)));
      // `cd x && ...` runs the rest in `x`, and so does `cd x; ...` when `x` is a folder that is there. After `||`, or when the `cd` itself
      // may be skipped, or when the folder is yet to be made, either folder may be the one.
      const there = s.next === ';' && !back && led.every(d => resolve(d, ['/']).some(q => kindOf(q) === 'dir'));
      bases = (s.next === '&&' || there) && simples[k - 1]?.next !== '||' ? led : [...new Set([...bases, ...led])];
      for (const b of bases) been.add(b);
    });
  }

  const vars = { HOME: homedir(), PWD: cwd, TMPDIR: tmpdir().replace(/\/+$/, '') };
  const line = scan(command, vars);
  if (line.deep) out.over = 'it nests commands too deep';
  if (!line.odd && !line.comment && isDrover(line.simples, cli)) {
    out.cls = 'drover';
    out.commands.push(blank(cli, line.simples[0]!.words.slice(1), [cwd]));
    return;
  }
  out.unread = line.odd || line.simples.some(s => s.odd && !loneVar(s));
  grouped = line.odd;
  stdinSomewhere = everySimple(line).some(s => s.stdin === true);
  out.writesFile = everySimple(line).some(s => s.fed !== undefined || s.redirects.some(r => r.write && !DEV.test(r.target)));
  run(line.simples, [cwd], false, 0);
  out.cls = line.simples.length ? ORDER[Math.max(1, hardest)]! : 'exec';
  out.opaque = out.unread || out.commands.some(c => c.vague);
}

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './helpers-git';

/*
 * Real git for the tests of the pull request driver, all under the OS temp directory: a work
 * repository whose origin is a local bare one at `<root>/acme/api.git`, a stand-in `gh`, and
 * recorders named `git` and `gh` to put on PATH. Nothing here reaches a remote host. Call
 * `isolate()` of helpers-git first; its `restore()` removes what these made.
 */

const IDENT = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
const GIT = Bun.which('git')!; // found before any test changes PATH

/** Runs `argv` (git by its real path) as a person would and returns what it printed, trimmed; throws when it fails. */
export function sh(argv: string[]): string {
  const r = Bun.spawnSync(argv[0] === 'git' ? [GIT, ...argv.slice(1)] : argv, { env: { ...process.env, ...IDENT, GIT_TERMINAL_PROMPT: '0' } });
  if (r.exitCode !== 0) throw new Error(`${argv.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

export interface PrRepos { root: string; work: string; bare: string; head: string; mainBefore: string; /** A new commit in the bare repository that the work repository does not have. */ foreign(): string }

/** `work` is on `feat/S-1-x`, one commit (`head`) ahead of `main`; the bare origin holds `main` only. */
export function prRepos(): PrRepos {
  const root = tmp('drover-pr-');
  const work = join(root, 'work');
  const bare = join(root, 'acme', 'api.git');
  mkdirSync(work);
  sh(['git', 'init', '-q', '--bare', '-b', 'main', bare]);
  sh(['git', '-C', work, 'init', '-q', '-b', 'main']);
  const commit = (file: string) => {
    writeFileSync(join(work, file), `${file}\n`);
    sh(['git', '-C', work, 'add', '-A']);
    sh(['git', '-C', work, 'commit', '-q', '-m', file]);
    return sh(['git', '-C', work, 'rev-parse', 'HEAD']);
  };
  const mainBefore = commit('a.txt');
  sh(['git', '-C', work, 'remote', 'add', 'origin', bare]);
  sh(['git', '-C', work, 'push', '-q', 'origin', 'main']);
  sh(['git', '-C', work, 'checkout', '-q', '-b', 'feat/S-1-x']);
  const head = commit('b.txt');
  let n = 0;
  const foreign = () => sh(['git', '--git-dir', bare, 'commit-tree', '-p', mainBefore, '-m', `theirs ${++n}`, `${mainBefore}^{tree}`]);
  return { root, work, bare, head, mainBefore, foreign };
}

const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1) : []);

/**
 * A stand-in `gh`: a script that appends its arguments, one per line, to a file, writes the names
 * of its environment's variables to another, prints `answer` (and `warning`, on its standard error)
 * and exits with `code`. `argv()` gives the arguments since it was last asked.
 */
export function ghStub(root: string): { path: string; answer(text: string, code?: number, warning?: string): void; argv(): string[]; envNames(): string[] } {
  const dir = join(root, 'gh-stub');
  mkdirSync(dir);
  const path = join(dir, 'gh');
  writeFileSync(path, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${dir}/argv'; done\nenv | cut -d= -f1 > '${dir}/env'\ncat '${dir}/warning' >&2\ncat '${dir}/answer'\ncat '${dir}/warning' >&2\nexit "$(cat '${dir}/code')"\n`, { mode: 0o755 });
  const answer = (text: string, code = 0, warning = '') => {
    writeFileSync(join(dir, 'answer'), text);
    writeFileSync(join(dir, 'warning'), warning);
    writeFileSync(join(dir, 'code'), String(code));
  };
  answer('');
  return {
    path, answer,
    argv() {
      const argv = lines(join(dir, 'argv'));
      rmSync(join(dir, 'argv'), { force: true });
      return argv;
    },
    envNames: () => lines(join(dir, 'env')),
  };
}

/**
 * A directory to put on PATH, holding a `git` that records its arguments and environment and then
 * runs the real git, and a `gh` that records its arguments and does nothing else.
 */
export function recorders(root: string): { bin: string; gitCalls(): string[][]; gitEnvNames(): string[]; ghCalls(): string[][] } {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${bin}/git-calls'\nenv | cut -d= -f1 > '${bin}/git-env'\nexec '${GIT}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${bin}/gh-calls'\n`, { mode: 0o755 });
  const calls = (file: string) => lines(join(bin, file)).map(l => l.split(' '));
  return { bin, gitCalls: () => calls('git-calls'), gitEnvNames: () => lines(join(bin, 'git-env')), ghCalls: () => calls('gh-calls') };
}

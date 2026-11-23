#!/usr/bin/env bun
/**
 * A stand-in for `gh` in the e2e suite: it reaches nothing but its own state file and the local bare
 * repositories beside it. The daemon runs it through the wrapper `ghWrapper` writes (helpers.ts),
 * which names the state file in `GH_STANDIN_STATE`: `{ prs: Record<url, StandinPr> }`.
 *
 * It answers the three commands the driver sends (src/pr/real.ts) and `auth token`:
 * - `pr list --repo <slug> --head <b> ...`: the open pull requests of that repo and branch;
 * - `pr view <url> --json ...`: the stored one; its `headRefOid`, when the state gives none, is the commit of its branch in the
 *   bare repository `<state's folder>/remotes/<slug>.git`;
 * - `pr create --repo <slug> --draft --head <b> --title <t> --body-file <f>`: adds an open draft and prints its link, after
 *   `GH_STANDIN_SLEEP_CREATE` milliseconds when that is set.
 * Any other command, or `pr create` without `--draft`, appends its arguments to `<state>.forbidden` and exits 1.
 * Every call appends its arguments, as one JSON line, to `<state>.log` before it does anything.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface StandinPr {
  number: number; url: string; repo: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; isDraft: boolean; title: string; body: string;
  headRefName: string; baseRefName: string; headRefOid?: string;
  statusCheckRollup: object[]; comments: object[]; reviews: object[]; additions: number; deletions: number; files: { path: string }[];
}
export interface StandinState { prs: Record<string, StandinPr> }

export function readState(file: string): StandinState {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { prs: {} };
}

/** Written whole and moved into place: a reader never sees half of it. */
export function writeState(file: string, state: StandinState): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${file}.tmp`, file);
}

const VALUED = ['--repo', '--head', '--state', '--json', '--title', '--body-file'];

async function main(argv: string[]): Promise<number> {
  const file = process.env.GH_STANDIN_STATE;
  if (!file) {
    console.error('gh stand-in: GH_STANDIN_STATE is not set');
    return 2;
  }
  appendFileSync(`${file}.log`, `${JSON.stringify(argv)}\n`);
  const flags: Record<string, string | true> = {};
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (VALUED.includes(a)) flags[a] = argv[++i] ?? '';
    else if (a.startsWith('--')) flags[a] = true;
    else words.push(a);
  }
  const forbidden = (): number => {
    appendFileSync(`${file}.forbidden`, `${JSON.stringify(argv)}\n`);
    console.error('gh stand-in: this command is not one drover may run');
    return 1;
  };
  const [group, command, target] = words;
  if (group === 'auth' && command === 'token') return 0;
  if (group !== 'pr') return forbidden();
  const state = readState(file);
  if (command === 'list') {
    const found = Object.values(state.prs).filter(p => p.repo === flags['--repo'] && p.headRefName === flags['--head'] && p.state === 'OPEN');
    console.log(JSON.stringify(found.map(p => ({
      url: p.url, number: p.number, state: p.state, isDraft: p.isDraft, isCrossRepository: false, headRepositoryOwner: { login: p.repo.split('/')[0] },
    }))));
    return 0;
  }
  if (command === 'view') {
    const pr = target === undefined ? undefined : state.prs[target];
    if (!pr) {
      console.error(`GraphQL: Could not resolve to a PullRequest with the number of ${target?.split('/').at(-1)}. (repository.pullRequest)`);
      return 1;
    }
    const bare = join(dirname(file), 'remotes', `${pr.repo}.git`);
    const head = pr.headRefOid ?? Bun.spawnSync(['git', '--git-dir', bare, 'rev-parse', '--verify', `refs/heads/${pr.headRefName}`]).stdout.toString().trim();
    console.log(JSON.stringify({ ...pr, headRefOid: head }));
    return 0;
  }
  if (command === 'create') {
    const repo = flags['--repo'], head = flags['--head'], title = flags['--title'], bodyFile = flags['--body-file'];
    if (flags['--draft'] !== true || typeof repo !== 'string' || typeof head !== 'string' || typeof title !== 'string' || typeof bodyFile !== 'string') return forbidden();
    const wait = Number(process.env.GH_STANDIN_SLEEP_CREATE ?? 0);
    if (wait > 0) await Bun.sleep(wait);
    const now = readState(file); // read again: the test may have written while this one slept
    const number = Math.max(0, ...Object.values(now.prs).filter(p => p.repo === repo).map(p => p.number)) + 1;
    const url = `https://github.com/${repo}/pull/${number}`;
    now.prs[url] = {
      number, url, repo, state: 'OPEN', isDraft: true, title, body: readFileSync(bodyFile, 'utf8'), headRefName: head, baseRefName: 'main',
      statusCheckRollup: [], comments: [], reviews: [], additions: 0, deletions: 0, files: [],
    };
    writeState(file, now);
    console.log(url);
    return 0;
  }
  return forbidden();
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

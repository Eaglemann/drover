import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { type GroupResult, runGroup } from '../engine/check';
import { FETCH_REFS } from '../engine/git';
import { local, onGithub, parsePrUrl, PR_ENV, PR_TIMEOUT_MS, type PrComment, type PrDriver, PrError, type PrState, REMOTE_URL_TIMEOUT_MS, slugOf } from './driver';

/*
 * The driver on real `git` and `gh`: the only file that starts a push, a fetch or `gh`. Every command
 * is an argv (never a shell string) in its own process group, with `PR_ENV` of the daemon's
 * environment and no prompt. Nothing here writes on a pull request, moves a remote branch backwards
 * or removes one. An answer is read from the command's standard output alone: what it warns about
 * on its standard error is kept for the output of a failure only. No fetch or push goes into
 * submodules or takes tags along, and a fetch goes into a ref of its own under `refs/drover-fetch/`
 * (`FETCH_REFS`), removed once read: never through the checkout's shared FETCH_HEAD, and without
 * moving a tracking ref (`--refmap=`). A ref a killed daemon left is removed at the next start
 * (`dropFetchRefs`, git.ts).
 *
 * Every command runs in the main checkout of a repository, never in a linked worktree (whose files
 * an agent wrote, and where git could find hooks). A remote is one the repository has by that name,
 * never a path or a URL. A push goes only to a remote with one URL, the same to fetch from and to
 * push to, and only when that URL is the one the caller expects.
 *
 * `test`: every method that takes a remote refuses one whose URL is not a local path, and without
 * `gh` given no `gh` is started at all, so a test reaches neither the network nor the `gh` on PATH.
 * `timeoutMs`: the time limit of a command, for a test of it.
 */

const NAME = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/; // a branch or remote name: no leading dash, nothing git or a refspec reads specially
const SHA = /^[0-9a-f]{40}$/;
const HEAD = /^[0-9a-f]{40,64}$/; // a pull request's head as GitHub names it (sha1 or sha256)
const VIEW_FIELDS = 'url,number,state,isDraft,title,body,headRefOid,headRefName,baseRefName,statusCheckRollup,comments,reviews,additions,deletions,files';
// What is kept of a pull request, all of it text someone else wrote. Sizes are bytes.
export const MAX_COMMENTS = 200; // the newest
const MAX_BODY = 8192; // of a comment
const MAX_TITLE = 1024;
const MAX_PR_BODY = 65536;
const MAX_AUTHOR = 100; // also of an id and a time
const MAX_REF = 255;
const MAX_FAILING = 100;
const MAX_CHECK_NAME = 200;
const MAX_FILES = 3000;
const MAX_PATH = 4096;
const GH_OUTPUT_LIMIT = 16 * 1024 * 1024; // of a pull request's JSON; a longer answer does not parse and fails
const FAILED_CONCLUSIONS = ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
const UNKNOWN_LIST = 'gh pr list gave an answer drover does not know (no isCrossRepository and headRepositoryOwner of a pull request): update gh, then try again';
const LOCAL_ONLY = 'in a test, drover reaches only local repositories';
const NOT_GITHUB = 'origin is not on github.com: pull requests on another host are not supported yet';
const NOT_MAIN = 'not the main checkout of a repository';

function env(): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  for (const k of PR_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

function named(...names: string[]): void {
  for (const n of names) if (!NAME.test(n)) throw new PrError('failed', 'not a branch or remote name drover passes to git');
}

type Json = Record<string, unknown>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((e): e is Json => typeof e === 'object' && e !== null) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
/** `v` as text of at most `bytes` bytes, cut between characters. */
function cut(v: unknown, bytes: number): string {
  const b = Buffer.from(str(v));
  return b.length <= bytes ? str(v) : b.subarray(0, bytes).toString().replace(/\uFFFD$/, '');
}
/**
 * Check runs carry `name`, `status` and `conclusion`; commit statuses `context` and `state`. Failing
 * when any ended badly, else pending when any has not ended, else passing; none when there is none.
 */
function checksOf(rollup: unknown): Pick<PrState, 'checks' | 'failing'> {
  const entries = list(rollup);
  const bad = entries.filter(e => FAILED_CONCLUSIONS.includes(str(e.conclusion)) || ['FAILURE', 'ERROR'].includes(str(e.state)));
  // A gh that prints every field of each entry gives a check run an empty `state` and a commit status an empty `status`: the one that
  // says something is read. An entry that says neither is not known to have ended or not: the answer is not one drover can read.
  if (entries.some(e => str(e.state) === '' && str(e.status) === '')) throw new PrError('failed', 'gh pr view gave a check with neither a state nor a status');
  const ended = (e: Json) => (str(e.state) !== '' ? e.state === 'SUCCESS' : e.status === 'COMPLETED');
  return {
    checks: bad.length ? 'failing' : !entries.length ? 'none' : entries.every(ended) ? 'passing' : 'pending',
    failing: bad.map(e => cut(str(e.name) || e.context, MAX_CHECK_NAME)).filter(Boolean).slice(0, MAX_FAILING),
  };
}

/**
 * The pull request's comments and its reviews (one with an empty body too), each under its id, in
 * the order of their times: the newest `MAX_COMMENTS` of them.
 */
function commentsOf(comments: unknown, reviews: unknown): PrComment[] {
  const one = (e: Json, at: unknown): PrComment => ({
    id: cut(e.id, MAX_AUTHOR), author: cut((e.author as Json | null)?.login, MAX_AUTHOR), at: cut(at, MAX_AUTHOR), body: cut(e.body, MAX_BODY),
  });
  return [...list(comments).map(c => one(c, c.createdAt)), ...list(reviews).map(r => one(r, r.submittedAt))]
    .filter(c => c.id !== '').sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).slice(-MAX_COMMENTS);
}

export function realPr(o: { gh?: string; test?: boolean; timeoutMs?: number } = {}): PrDriver {
  const limit = o.timeoutMs ?? PR_TIMEOUT_MS;

  /** A linked worktree has a `.git` file, a main checkout a `.git` folder of its own with its `HEAD` in it (from an empty one git would walk up to another repository). */
  function mainCheckout(repoPath: string): void {
    const git = join(repoPath, '.git');
    if (lstatSync(git, { throwIfNoEntry: false })?.isDirectory() !== true || lstatSync(join(git, 'HEAD'), { throwIfNoEntry: false })?.isFile() !== true) throw new PrError('failed', NOT_MAIN);
  }

  async function git(repoPath: string, args: string[], timeoutMs = limit, pgidFile?: string): Promise<GroupResult> {
    mainCheckout(repoPath);
    try {
      return await runGroup(['git', ...args], repoPath, env(), timeoutMs, pgidFile).result;
    } catch (e) {
      throw new PrError('failed', `git could not be run: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** What the command printed, or `failed` with its output. */
  async function gitOut(repoPath: string, args: string[], what: string, timeoutMs = limit): Promise<string> {
    const r = await git(repoPath, args, timeoutMs);
    if (r.code !== 0) throw new PrError('failed', what, r.output);
    return r.stdout.trim();
  }

  /** Fetches `ref` of the remote into a ref of its own, gives `read` that ref, and removes it. */
  async function fetched<T>(repoPath: string, remote: string, ref: string, read: (own: string) => Promise<T>): Promise<T> {
    const own = `${FETCH_REFS}${randomUUID()}`;
    try {
      await gitOut(repoPath, ['fetch', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', '--refmap=', remote, `${ref}:${own}`], `git fetch from ${remote} failed`);
      return await read(own);
    } finally {
      await git(repoPath, ['update-ref', '-d', own]).catch(() => {}); // what the try threw is what the caller gets
    }
  }

  async function gh(repoPath: string, args: string[], pgidFile?: string): Promise<GroupResult> {
    mainCheckout(repoPath);
    const bin = o.gh ?? 'gh';
    const vars = env();
    try {
      return await runGroup([bin, ...args], repoPath, vars, limit, pgidFile, GH_OUTPUT_LIMIT).result;
    } catch (e) {
      if (Bun.which(bin, { PATH: vars.PATH ?? '' }) === null) throw new PrError('no_gh', 'gh (the GitHub CLI) was not found');
      throw new PrError('failed', `gh could not be run: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Before any `gh` method does anything: a test without its own `gh` starts none. */
  function ghAllowed(): void {
    if (o.test && o.gh === undefined) throw new PrError('no_gh', 'in a test, gh runs only when DROVER_GH names it');
  }

  const hosted = (url: string): boolean => onGithub(url) || (o.test === true && local(url));

  const remoteUrl = async (repoPath: string, remote: string): Promise<string | null> => {
    named(remote);
    const r = await git(repoPath, ['remote', 'get-url', remote], Math.min(REMOTE_URL_TIMEOUT_MS, limit));
    if (r.timedOut) throw new PrError('failed', `the URL of ${remote} could not be read in time`, r.output); // not "no such remote"
    return r.code === 0 ? r.stdout.trim() : null;
  };

  /**
   * Checks the names and that the repository has a remote of that name (a path or a URL is none), and
   * gives every URL it fetches from and pushes to, as git would use them (`insteadOf` and
   * `pushInsteadOf` applied). In a test all of them must be local.
   */
  async function reach(repoPath: string, remote: string, ...names: string[]): Promise<{ fetch: string[]; push: string[] }> {
    named(remote, ...names);
    const urls = async (...which: string[]) =>
      (await gitOut(repoPath, ['remote', 'get-url', ...which, '--all', remote], `the URL of ${remote} could not be read`, REMOTE_URL_TIMEOUT_MS)).split('\n').filter(Boolean);
    if (!(await gitOut(repoPath, ['remote'], 'the remotes could not be listed', REMOTE_URL_TIMEOUT_MS)).split('\n').includes(remote)) throw new PrError('no_remote', `no remote named ${remote}`);
    const fetch = await urls();
    const push = await urls('--push');
    if (o.test && ![...fetch, ...push].every(local)) throw new PrError('test_remote', LOCAL_ONLY);
    return { fetch, push };
  }

  /** `owner/repo` of origin, which must be on github.com (in a test a local repository stands in for it). */
  async function slug(repoPath: string): Promise<string> {
    const url = await remoteUrl(repoPath, 'origin');
    const s = url === null ? null : slugOf(url);
    if (url === null || s === null) throw new PrError('no_remote', 'no remote named origin');
    if (!hosted(url)) throw new PrError('failed', NOT_GITHUB);
    return s;
  }

  return {
    hosted,
    remoteUrl,

    async remoteHead(repoPath, remote, branch) {
      await reach(repoPath, remote, branch);
      const ref = `refs/heads/${branch}`;
      const out = await gitOut(repoPath, ['ls-remote', '--heads', remote, ref], `git ls-remote of ${remote} failed`);
      return out.split('\n').map(l => l.split('\t')).find(([sha, name]) => name === ref && SHA.test(sha!))?.[0] ?? null;
    },

    async push(repoPath, remote, branch, expectUrl, sha, pgidFile) {
      mainCheckout(repoPath);
      if (!HEAD.test(sha)) throw new PrError('failed', 'not a commit id'); // never a name git would resolve again, or a refspec
      const { fetch, push } = await reach(repoPath, remote, branch);
      if (fetch.length !== 1 || push.length !== 1 || fetch[0] !== push[0]) throw new PrError('remote_changed', 'the remote pushes somewhere else than it fetches from');
      if (fetch[0] !== expectUrl) throw new PrError('remote_changed', 'the remote is not the one that was approved');
      const r = await git(repoPath, ['push', '--no-recurse-submodules', '--no-follow-tags', remote, `${sha}:refs/heads/${branch}`], limit, pgidFile);
      if (r.timedOut) throw new PrError('unsure', `git push to ${remote} did not end in time`, r.output); // it may have arrived
      if (r.code !== 0) throw new PrError('rejected', `git push to ${remote} failed`, r.output);
    },

    async find(repoPath, branch, pgidFile) {
      ghAllowed();
      named(branch);
      const repo = await slug(repoPath);
      const r = await gh(repoPath, ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'url,number,state,isDraft,isCrossRepository,headRepositoryOwner'], pgidFile);
      if (r.code !== 0) throw new PrError('failed', 'gh pr list failed', r.output);
      let found: unknown;
      try {
        found = JSON.parse(r.stdout);
      } catch {
        throw new PrError('failed', 'gh pr list gave no JSON', r.output);
      }
      // `--head` matches a branch name in any repository: only a pull request from origin's own repository is the ticket's, never a fork's.
      const owner = repo.split('/')[0]!.toLowerCase();
      const login = (p: Json): string => str((p.headRepositoryOwner as Json | null)?.login);
      const first = list(found).find(p => p.isCrossRepository === false && login(p).toLowerCase() === owner);
      // Entries, and none that says both things as drover knows them: another gh. Not "no pull request": a second one would be tried.
      if (!first && list(found).length && !list(found).some(p => typeof p.isCrossRepository === 'boolean' && login(p) !== '')) throw new PrError('failed', UNKNOWN_LIST, r.output);
      if (!first) return null;
      const parsed = parsePrUrl(str(first.url));
      if (!parsed) throw new PrError('failed', 'gh pr list gave no pull request link', r.output);
      return { url: str(first.url), number: parsed.number };
    },

    async createDraft(repoPath, { branch, title, bodyFile, pgidFile }) {
      ghAllowed();
      named(branch);
      const repo = await slug(repoPath);
      const r = await gh(repoPath, ['pr', 'create', '--repo', repo, '--draft', '--head', branch, '--title', title, '--body-file', bodyFile], pgidFile);
      if (r.code !== 0) throw new PrError('failed', 'gh pr create failed', r.output);
      const url = r.stdout.trim().split('\n').at(-1)!;
      const parsed = parsePrUrl(url);
      if (!parsed) throw new PrError('failed', 'gh pr create gave no pull request link', r.output);
      return { url, number: parsed.number };
    },

    async view(repoPath, url) {
      ghAllowed();
      const parsed = parsePrUrl(url);
      if (!parsed) throw new PrError('failed', 'not a pull request link');
      await slug(repoPath);
      const r = await gh(repoPath, ['pr', 'view', url, '--json', VIEW_FIELDS]);
      if (r.code !== 0) throw new PrError(/Could not resolve to a (PullRequest|Repository) with the /.test(r.output) ? 'not_found' : 'failed', 'gh pr view failed', r.output);
      let pr: Json;
      try {
        pr = JSON.parse(r.stdout);
      } catch {
        throw new PrError('failed', 'gh pr view gave no JSON', r.output);
      }
      const state = str(pr?.state).toLowerCase();
      if (state !== 'open' && state !== 'merged' && state !== 'closed') throw new PrError('failed', 'gh pr view gave no state', r.output);
      const head = str(pr.headRefOid);
      if (!HEAD.test(head)) throw new PrError('failed', 'gh pr view gave no head commit', r.output);
      return {
        url, number: parsed.number, state, draft: pr.isDraft === true, title: cut(pr.title, MAX_TITLE), body: cut(pr.body, MAX_PR_BODY),
        head, headRef: cut(pr.headRefName, MAX_REF), baseRef: cut(pr.baseRefName, MAX_REF),
        ...checksOf(pr.statusCheckRollup), comments: commentsOf(pr.comments, pr.reviews),
        additions: num(pr.additions), deletions: num(pr.deletions), files: list(pr.files).map(f => cut(f.path, MAX_PATH)).filter(Boolean).slice(0, MAX_FILES),
      };
    },

    async fetchHead(repoPath, remote, number) {
      await reach(repoPath, remote);
      if (!Number.isInteger(number) || number < 1) throw new PrError('failed', 'not a pull request number');
      return fetched(repoPath, remote, `refs/pull/${number}/head`, own => gitOut(repoPath, ['rev-parse', '--verify', `${own}^{commit}`], 'the fetched commit could not be read'));
    },

    async mergeBase(repoPath, remote, baseRef, head) {
      await reach(repoPath, remote, baseRef);
      if (!SHA.test(head)) throw new PrError('failed', 'not a commit id');
      return fetched(repoPath, remote, `refs/heads/${baseRef}`, async own => {
        const r = await git(repoPath, ['merge-base', own, head]);
        if (r.code === 1) return null; // no common commit
        if (r.code !== 0) throw new PrError('failed', 'git merge-base failed', r.output);
        return r.stdout.trim();
      });
    },

    async branchAt(repoPath, name, sha) {
      named(name);
      if (!name.startsWith('drover/review/')) throw new PrError('failed', 'only a drover/review/ branch is set');
      if (!SHA.test(sha)) throw new PrError('failed', 'not a commit id');
      await gitOut(repoPath, ['update-ref', `refs/heads/${name}`, sha], 'git update-ref failed');
    },
  };
}

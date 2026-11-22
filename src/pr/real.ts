import { randomUUID } from 'node:crypto';
import { type GroupResult, runGroup } from '../engine/check';
import { parsePrUrl, PR_ENV, PR_TIMEOUT_MS, type PrComment, type PrDriver, PrError, type PrState, REMOTE_URL_TIMEOUT_MS, slugOf } from './driver';

/*
 * The driver on real `git` and `gh`: the only file that starts a push, a fetch or `gh`. Every command
 * is an argv (never a shell string) in its own process group, with `PR_ENV` of the daemon's
 * environment and no prompt. Nothing here writes on a pull request, moves a remote branch backwards
 * or removes one. An answer is read from the command's standard output alone: what it warns about
 * on its standard error is kept for the output of a failure only. No fetch or push goes into
 * submodules, and a fetch goes into a ref of its own under `refs/drover/fetch/`, removed once
 * read, never through the checkout's shared FETCH_HEAD.
 *
 * `test`: every method that takes a remote refuses one whose URL is not a local path, and without
 * `gh` given no `gh` is started at all, so a test reaches neither the network nor the `gh` on PATH.
 */

const NAME = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/; // a branch or remote name: no leading dash, nothing git or a refspec reads specially
const SHA = /^[0-9a-f]{40}$/;
const VIEW_FIELDS = 'url,number,state,isDraft,title,body,headRefOid,headRefName,baseRefName,statusCheckRollup,comments,reviews,additions,deletions,files';
const MAX_COMMENTS = 200;
const MAX_BODY = 8192;
const GH_OUTPUT_LIMIT = 16 * 1024 * 1024; // of a pull request's JSON; a longer answer does not parse and fails
const FAILED_CONCLUSIONS = ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'];
const LOCAL_ONLY = 'in a test, drover reaches only local repositories';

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

/**
 * Check runs carry `name`, `status` and `conclusion`; commit statuses `context` and `state`. Failing
 * when any ended badly, else pending when any has not ended, else passing; none when there is none.
 */
function checksOf(rollup: unknown): Pick<PrState, 'checks' | 'failing'> {
  const entries = list(rollup);
  const failing = entries.filter(e => FAILED_CONCLUSIONS.includes(str(e.conclusion)) || ['FAILURE', 'ERROR'].includes(str(e.state))).map(e => str(e.name) || str(e.context));
  const ended = (e: Json) => (typeof e.state === 'string' ? e.state === 'SUCCESS' : e.status === 'COMPLETED');
  return { checks: failing.length ? 'failing' : !entries.length ? 'none' : entries.every(ended) ? 'passing' : 'pending', failing };
}

/** The pull request's comments, then its reviews (one with an empty body too), each under its id. */
function commentsOf(comments: unknown, reviews: unknown): PrComment[] {
  const one = (e: Json, at: unknown): PrComment => ({
    id: str(e.id), author: str((e.author as Json | null)?.login), at: str(at), body: Buffer.from(str(e.body)).subarray(0, MAX_BODY).toString(),
  });
  return [...list(comments).map(c => one(c, c.createdAt)), ...list(reviews).map(r => one(r, r.submittedAt))].filter(c => c.id !== '').slice(0, MAX_COMMENTS);
}

export function realPr(o: { gh?: string; test?: boolean } = {}): PrDriver {
  async function git(repoPath: string, args: string[], timeoutMs = PR_TIMEOUT_MS): Promise<GroupResult> {
    try {
      return await runGroup(['git', ...args], repoPath, env(), timeoutMs).result;
    } catch (e) {
      throw new PrError('failed', `git could not be run: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** What the command printed, or `failed` with its output. */
  async function gitOut(repoPath: string, args: string[], what: string): Promise<string> {
    const r = await git(repoPath, args);
    if (r.code !== 0) throw new PrError('failed', what, r.output);
    return r.stdout.trim();
  }

  /** Fetches `ref` of the remote into a ref of its own, gives `read` that ref, and removes it. */
  async function fetched<T>(repoPath: string, remote: string, ref: string, read: (own: string) => Promise<T>): Promise<T> {
    const own = `refs/drover/fetch/${randomUUID()}`;
    try {
      await gitOut(repoPath, ['fetch', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', remote, `${ref}:${own}`], `git fetch from ${remote} failed`);
      return await read(own);
    } finally {
      await git(repoPath, ['update-ref', '-d', own]);
    }
  }

  async function gh(repoPath: string, args: string[]): Promise<GroupResult> {
    const bin = o.gh ?? 'gh';
    const vars = env();
    try {
      return await runGroup([bin, ...args], repoPath, vars, PR_TIMEOUT_MS, undefined, GH_OUTPUT_LIMIT).result;
    } catch (e) {
      if (Bun.which(bin, { PATH: vars.PATH ?? '' }) === null) throw new PrError('no_gh', 'gh (the GitHub CLI) was not found');
      throw new PrError('failed', `gh could not be run: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Before any `gh` method does anything: a test without its own `gh` starts none. */
  function ghAllowed(): void {
    if (o.test && o.gh === undefined) throw new PrError('no_gh', 'in a test, gh runs only when DROVER_GH names it');
  }

  const remoteUrl = async (repoPath: string, remote: string): Promise<string | null> => {
    named(remote);
    const r = await git(repoPath, ['remote', 'get-url', remote], REMOTE_URL_TIMEOUT_MS);
    return r.code === 0 ? r.stdout.trim() : null;
  };

  /** Checks the names, and in a test that every URL of the remote, to fetch from and to push to, is local. */
  async function reach(repoPath: string, remote: string, ...names: string[]): Promise<void> {
    named(remote, ...names);
    if (!o.test) return;
    for (const which of [['--all'], ['--push', '--all']]) {
      const r = await git(repoPath, ['remote', 'get-url', ...which, remote], REMOTE_URL_TIMEOUT_MS);
      if (r.code !== 0) throw new PrError('no_remote', `no remote named ${remote}`);
      if (!r.stdout.trim().split('\n').every(u => u.startsWith('/') || u.startsWith('file://'))) throw new PrError('test_remote', LOCAL_ONLY);
    }
  }

  async function slug(repoPath: string): Promise<string> {
    const url = await remoteUrl(repoPath, 'origin');
    const s = url === null ? null : slugOf(url);
    if (s === null) throw new PrError('no_remote', 'no remote named origin');
    return s;
  }

  return {
    remoteUrl,

    async remoteHead(repoPath, remote, branch) {
      await reach(repoPath, remote, branch);
      const ref = `refs/heads/${branch}`;
      const out = await gitOut(repoPath, ['ls-remote', '--heads', remote, ref], `git ls-remote of ${remote} failed`);
      return out.split('\n').map(l => l.split('\t')).find(([sha, name]) => name === ref && SHA.test(sha!))?.[0] ?? null;
    },

    async push(repoPath, remote, branch) {
      await reach(repoPath, remote, branch);
      const r = await git(repoPath, ['push', '--no-recurse-submodules', remote, `refs/heads/${branch}:refs/heads/${branch}`]);
      if (r.code !== 0) throw new PrError('rejected', `git push to ${remote} failed`, r.output);
    },

    async find(repoPath, branch) {
      ghAllowed();
      named(branch);
      const repo = await slug(repoPath);
      const r = await gh(repoPath, ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'url,number,state,isDraft']);
      if (r.code !== 0) throw new PrError('failed', 'gh pr list failed', r.output);
      let found: unknown;
      try {
        found = JSON.parse(r.stdout);
      } catch {
        throw new PrError('failed', 'gh pr list gave no JSON', r.output);
      }
      const first = list(found)[0];
      if (!first) return null;
      const parsed = parsePrUrl(str(first.url));
      if (!parsed) throw new PrError('failed', 'gh pr list gave no pull request link', r.output);
      return { url: str(first.url), number: parsed.number };
    },

    async createDraft(repoPath, { branch, title, bodyFile }) {
      ghAllowed();
      named(branch);
      const repo = await slug(repoPath);
      const r = await gh(repoPath, ['pr', 'create', '--repo', repo, '--draft', '--head', branch, '--title', title, '--body-file', bodyFile]);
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
      const r = await gh(repoPath, ['pr', 'view', url, '--json', VIEW_FIELDS]);
      if (r.code !== 0) throw new PrError(/could not resolve to a|not found/i.test(r.output) ? 'not_found' : 'failed', 'gh pr view failed', r.output);
      let pr: Json;
      try {
        pr = JSON.parse(r.stdout);
      } catch {
        throw new PrError('failed', 'gh pr view gave no JSON', r.output);
      }
      const state = str(pr?.state).toLowerCase();
      if (state !== 'open' && state !== 'merged' && state !== 'closed') throw new PrError('failed', 'gh pr view gave no state', r.output);
      return {
        url, number: parsed.number, state, draft: pr.isDraft === true, title: str(pr.title), body: str(pr.body),
        head: str(pr.headRefOid), headRef: str(pr.headRefName), baseRef: str(pr.baseRefName),
        ...checksOf(pr.statusCheckRollup), comments: commentsOf(pr.comments, pr.reviews),
        additions: num(pr.additions), deletions: num(pr.deletions), files: list(pr.files).map(f => str(f.path)).filter(Boolean),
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

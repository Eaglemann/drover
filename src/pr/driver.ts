import { KEEP_ENV } from '../engine/check';

/*
 * The one interface through which drover talks to a git remote and to GitHub (`gh`). It can push one
 * branch, open a draft pull request, and read. It has no method that comments on, reviews, approves,
 * readies, merges, edits or closes a pull request, force pushes, or deletes a remote branch.
 */

/** The only form of a pull request link drover takes: nothing before, nothing after. */
export const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,8})$/;

export function parsePrUrl(url: string): { owner: string; repo: string; number: number } | null {
  const m = PR_URL.exec(url);
  if (!m || m[2] === '.' || m[2] === '..') return null;
  return { owner: m[1]!, repo: m[2]!, number: Number(m[3]) };
}

/**
 * `owner/repo` of a remote URL in its https, ssh (`git@host:owner/repo.git`) and path forms: the last
 * two segments, `.git` and a trailing `/` dropped. Case is kept: callers compare without case.
 */
export function slugOf(remoteUrl: string): string | null {
  const parts = remoteUrl.replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).filter(Boolean);
  return parts.length < 2 ? null : parts.slice(-2).join('/');
}

/** Whether a remote URL names a local repository: an absolute path or `file://`. */
export const local = (url: string): boolean => url.startsWith('/') || url.startsWith('file://');
/**
 * Whether a remote URL is on github.com: one of the forms listed (https with an optional user, ssh and its short form as `git@`), nothing
 * else. A host is not picked out of the URL: git and a URL parser do not agree on every spelling.
 */
export const onGithub = (url: string): boolean => /^https:\/\/([^@/:\\]+@)?github\.com(:443)?\//i.test(url) || /^(ssh:\/\/)?git@github\.com(:22)?[:/]/i.test(url);

/** What `git push`, `git fetch` and `gh` get of the daemon's environment. */
export const PR_ENV = [...KEEP_ENV, 'SSH_AUTH_SOCK'];
export const PR_TIMEOUT_MS = 120_000;
export const REMOTE_URL_TIMEOUT_MS = 5000; // `git remote get-url` is local

/**
 * `rejected`: the remote refused the push, nothing was sent. `unsure`: the push did not end in time and may have arrived.
 * `remote_changed`: the remote is not one URL, the same to fetch from and to push to, and the one expected; nothing was sent.
 */
export class PrError extends Error {
  constructor(public code: 'no_remote' | 'rejected' | 'no_gh' | 'not_found' | 'test_remote' | 'remote_changed' | 'unsure' | 'failed', message: string, public output = '') {
    super(message);
  }
}

export interface PrRef { url: string; number: number }
/** A pull request comment or a review, under its id. Inline review comments are not read, so there is no path and no line. */
export interface PrComment { id: string; author: string; at: string; body: string }
export interface PrState extends PrRef {
  state: 'open' | 'merged' | 'closed'; draft: boolean; title: string; body: string; head: string; headRef: string; baseRef: string;
  checks: 'none' | 'pending' | 'passing' | 'failing'; failing: string[]; comments: PrComment[]; additions: number; deletions: number; files: string[];
}

export interface PrDriver {
  /** Whether a remote's URL is one whose pull requests this driver reads: on github.com; for a driver in test mode a local repository stands in for it. Asks nothing of git. */
  hosted(url: string): boolean;
  /** The remote's URL, null when the repository has no such remote. */
  remoteUrl(repoPath: string, remote: string): Promise<string | null>;
  /** The commit of the branch on the remote, null when it has no such branch. */
  remoteHead(repoPath: string, remote: string, branch: string): Promise<string | null>;
  /**
   * Sends the commit `sha` (a full commit id: the one the caller checked, whatever the local branch is at by now) to the branch `branch` of
   * the remote, and nothing else, when the remote's one URL is `expectUrl` (the one a human was shown).
   * `pgidFile` (here and below): where the command's process group is recorded while it runs, so that a daemon started after this one was
   * killed can end it (check.ts `recordCheck`).
   */
  push(repoPath: string, remote: string, branch: string, expectUrl: string, sha: string, pgidFile?: string): Promise<void>;
  /** The open pull request of origin's repository for its own branch of that name, else null: a closed or merged one, or one from a fork, is never returned. */
  find(repoPath: string, branch: string, pgidFile?: string): Promise<PrRef | null>;
  createDraft(repoPath: string, o: { branch: string; title: string; bodyFile: string; pgidFile?: string }): Promise<PrRef>;
  view(repoPath: string, url: string): Promise<PrState>;
  /** Fetches the pull request's head; its commit. */
  fetchHead(repoPath: string, remote: string, number: number): Promise<string>;
  /** The merge base of the remote's `baseRef`, fetched first, and `head`; null when they share no commit. */
  mergeBase(repoPath: string, remote: string, baseRef: string, head: string): Promise<string | null>;
  /** Sets the local branch `name`, which must start with `drover/review/`, to `sha`. */
  branchAt(repoPath: string, name: string, sha: string): Promise<void>;
}

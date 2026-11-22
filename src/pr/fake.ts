import { local, onGithub, type PrDriver, PrError, type PrRef, type PrState, slugOf } from './driver';

/**
 * A driver that reaches nothing: it answers from what a test put in it and records every call.
 * `remotes`: origin's URL by repository path (the main checkout); `heads`: the remote's commit by
 * repository path, then branch name; `prs`: pull requests by URL. `createDraft` adds an open draft to `prs`; `push` puts
 * its commit in `heads`.
 */
export class FakePr implements PrDriver {
  calls: { method: keyof PrDriver; args: unknown[] }[] = [];
  remotes: Record<string, string | null> = {};
  heads: Record<string, Record<string, string>> = {};
  prs: Record<string, PrState> = {};
  /** As the real driver in test mode: a local repository stands in for github.com (`hosted`). */
  test = false;
  /** What `mergeBase` answers. */
  mergeBaseOf: string | null = 'BASE';
  private failures = new Map<keyof PrDriver, PrError[]>();
  private holds = new Map<keyof PrDriver, Promise<void>[]>();

  /** The next call of `method` fails with `e`. */
  failNext(method: keyof PrDriver, e: PrError): void {
    this.failures.set(method, [...(this.failures.get(method) ?? []), e]);
  }

  /** The next call of `method` waits until the returned function is called. */
  hold(method: keyof PrDriver): () => void {
    let release!: () => void;
    this.holds.set(method, [...(this.holds.get(method) ?? []), new Promise<void>(r => (release = r))]);
    return release;
  }

  private async record(method: keyof PrDriver, args: unknown[]): Promise<void> {
    this.calls.push({ method, args });
    await this.holds.get(method)?.shift();
    const e = this.failures.get(method)?.shift();
    if (e) throw e;
  }

  private slug(repoPath: string): string {
    const url = this.remotes[repoPath];
    const slug = url ? slugOf(url) : null;
    if (slug === null) throw new PrError('no_remote', 'no remote named origin');
    return slug;
  }

  hosted(url: string): boolean {
    return onGithub(url) || (this.test && local(url));
  }

  async remoteUrl(repoPath: string, remote: string): Promise<string | null> {
    await this.record('remoteUrl', [repoPath, remote]);
    return this.remotes[repoPath] ?? null;
  }

  async remoteHead(repoPath: string, remote: string, branch: string): Promise<string | null> {
    await this.record('remoteHead', [repoPath, remote, branch]);
    return this.heads[repoPath]?.[branch] ?? null;
  }

  async push(repoPath: string, remote: string, branch: string, expectUrl: string, sha: string): Promise<void> {
    await this.record('push', [repoPath, remote, branch, expectUrl, sha]);
    if (this.remotes[repoPath] !== expectUrl) throw new PrError('remote_changed', 'the remote is not the one that was approved');
    this.heads[repoPath] = { ...this.heads[repoPath], [branch]: sha };
  }

  async find(repoPath: string, branch: string): Promise<PrRef | null> {
    await this.record('find', [repoPath, branch]);
    const prefix = `https://github.com/${this.slug(repoPath)}/pull/`.toLowerCase();
    const pr = Object.values(this.prs).find(p => p.state === 'open' && p.headRef === branch && p.url.toLowerCase().startsWith(prefix));
    return pr ? { url: pr.url, number: pr.number } : null;
  }

  async createDraft(repoPath: string, o: { branch: string; title: string; bodyFile: string }): Promise<PrRef> {
    await this.record('createDraft', [repoPath, o]);
    const number = Math.max(0, ...Object.values(this.prs).map(p => p.number)) + 1;
    const url = `https://github.com/${this.slug(repoPath)}/pull/${number}`;
    this.prs[url] = {
      url, number, state: 'open', draft: true, title: o.title, body: '', head: this.heads[repoPath]?.[o.branch] ?? '', headRef: o.branch, baseRef: 'main',
      checks: 'none', failing: [], comments: [], additions: 0, deletions: 0, files: [],
    };
    return { url, number };
  }

  async view(repoPath: string, url: string): Promise<PrState> {
    await this.record('view', [repoPath, url]);
    const pr = this.prs[url];
    if (!pr) throw new PrError('not_found', 'no such pull request');
    return structuredClone(pr);
  }

  async fetchHead(repoPath: string, remote: string, number: number): Promise<string> {
    await this.record('fetchHead', [repoPath, remote, number]);
    const pr = Object.values(this.prs).find(p => p.number === number);
    if (!pr) throw new PrError('not_found', 'no such pull request');
    return pr.head;
  }

  async mergeBase(repoPath: string, remote: string, baseRef: string, head: string): Promise<string | null> {
    await this.record('mergeBase', [repoPath, remote, baseRef, head]);
    return this.mergeBaseOf;
  }

  async branchAt(repoPath: string, name: string, sha: string): Promise<void> {
    await this.record('branchAt', [repoPath, name, sha]);
  }
}

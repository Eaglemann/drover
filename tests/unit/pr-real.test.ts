import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prDriver } from '../../src/daemon/main';
import type { PrDriver } from '../../src/pr/driver';
import { FakePr } from '../../src/pr/fake';
import { realPr } from '../../src/pr/real';
import { isolate, restore } from './helpers-git';
import { ghStub, type PrRepos, prRepos, recorders, sh } from './helpers-pr';

/*
 * The real driver on real git: a work repository whose origin is a local bare one, and a stand-in
 * `gh`. No test here reaches a remote host or runs the `gh` of the developer's PATH: wherever a
 * `gh` could be looked up on PATH, PATH holds the recorder's folder and the system's only.
 */

const url = 'https://github.com/acme/api/pull/17';
const savedPath = process.env.PATH;
let r: PrRepos;
let work: string, bare: string, head: string, mainBefore: string, bodyFile: string;
let stub: ReturnType<typeof ghStub>;
let rec: ReturnType<typeof recorders>;
let pr: PrDriver;

/** From here to the end of the test, `git` and `gh` on PATH are the recorders. */
const record = () => (process.env.PATH = `${rec.bin}:/usr/bin:/bin`);

beforeAll(() => void isolate());
afterAll(restore);
beforeEach(() => {
  r = prRepos();
  ({ work, bare, head, mainBefore } = r);
  stub = ghStub(r.root);
  rec = recorders(r.root);
  bodyFile = join(r.root, 'body.md');
  writeFileSync(bodyFile, 'Adds X\n');
  pr = realPr({ gh: stub.path, test: true });
});
afterEach(() => {
  process.env.PATH = savedPath;
  delete process.env.AWS_SECRET_ACCESS_KEY;
});

test('push sends the branch and nothing else, without force', async () => {
  await pr.push(work, 'origin', 'feat/S-1-x');
  expect(sh(['git', '--git-dir', bare, 'rev-parse', 'refs/heads/feat/S-1-x'])).toBe(head);
  expect(sh(['git', '--git-dir', bare, 'for-each-ref', '--format=%(refname)'])).toBe('refs/heads/feat/S-1-x\nrefs/heads/main');
});

test('push runs exactly git push --no-recurse-submodules <remote> refs/heads/<b>:refs/heads/<b>', async () => {
  record();
  await pr.push(work, 'origin', 'feat/S-1-x');
  expect(rec.gitCalls().filter(c => c[0] !== 'remote')).toEqual([['push', '--no-recurse-submodules', 'origin', 'refs/heads/feat/S-1-x:refs/heads/feat/S-1-x']]);
});

test('a non-fast-forward push is rejected with git\'s output and the remote is unchanged', async () => {
  const theirs = r.foreign();
  sh(['git', '--git-dir', bare, 'update-ref', 'refs/heads/feat/S-1-x', theirs]);
  await expect(pr.push(work, 'origin', 'feat/S-1-x')).rejects.toMatchObject({ code: 'rejected', message: 'git push to origin failed', output: expect.stringContaining('rejected') });
  expect(sh(['git', '--git-dir', bare, 'rev-parse', 'refs/heads/feat/S-1-x'])).toBe(theirs);
});

test('a branch name starting with a dash never reaches git', async () => {
  record();
  await expect(pr.push(work, 'origin', '--mirror')).rejects.toMatchObject({ code: 'failed' });
  await expect(pr.push(work, '-o', 'main')).rejects.toMatchObject({ code: 'failed' });
  expect(rec.gitCalls()).toEqual([]);
});

test.each(['-x', 'a b', 'a:b', '+main', 'a~1', 'a^', 'a*', 'a\nb', 'a;b', '$(id)', ''])('the name %p never reaches git or gh', async name => {
  record();
  for (const call of [() => pr.push(work, 'origin', name), () => pr.push(work, name, 'main'), () => pr.remoteHead(work, 'origin', name), () => pr.remoteUrl(work, name),
    () => pr.fetchHead(work, name, 1), () => pr.mergeBase(work, 'origin', name, head),
    () => pr.find(work, name), () => pr.createDraft(work, { branch: name, title: 't', bodyFile })]) {
    await expect(call()).rejects.toMatchObject({ code: 'failed' });
  }
  // After the prefix a dash is an ordinary character of a branch name.
  if (name !== '-x') await expect(pr.branchAt(work, `drover/review/${name || ' '}`, head)).rejects.toMatchObject({ code: 'failed' });
  expect(rec.gitCalls()).toEqual([]);
  expect(stub.argv()).toEqual([]);
});

test('in a test, a remote that is not local is refused before git runs', async () => {
  sh(['git', '-C', work, 'remote', 'set-url', 'origin', 'https://github.com/acme/api.git']);
  record();
  for (const call of [() => pr.push(work, 'origin', 'main'), () => pr.remoteHead(work, 'origin', 'main'), () => pr.fetchHead(work, 'origin', 1), () => pr.mergeBase(work, 'origin', 'main', head)]) {
    await expect(call()).rejects.toMatchObject({ code: 'test_remote', message: 'in a test, drover reaches only local repositories' });
  }
  expect(rec.gitCalls().length).toBeGreaterThan(0);
  expect(rec.gitCalls().filter(c => c[0] !== 'remote')).toEqual([]); // only `git remote get-url` ran
});

test('in a test, a remote that only pushes somewhere not local is refused too', async () => {
  sh(['git', '-C', work, 'remote', 'set-url', '--push', 'origin', 'git@github.com:acme/api.git']);
  record();
  await expect(pr.push(work, 'origin', 'main')).rejects.toMatchObject({ code: 'test_remote' });
  expect(rec.gitCalls().filter(c => c[0] !== 'remote')).toEqual([]);
});

test('in a test, a file:// remote is local, and a remote that does not exist is no_remote', async () => {
  sh(['git', '-C', work, 'remote', 'set-url', 'origin', `file://${bare}`]);
  expect(await pr.remoteHead(work, 'origin', 'main')).toBe(mainBefore);
  await expect(pr.push(work, 'upstream', 'main')).rejects.toMatchObject({ code: 'no_remote', message: 'no remote named upstream' });
});

test('in a test without DROVER_GH, gh is never started', async () => { // C4
  const bare = realPr({ test: true });
  record();
  for (const call of [() => bare.find(work, 'main'), () => bare.view(work, url), () => bare.createDraft(work, { branch: 'main', title: 't', bodyFile })]) {
    await expect(call()).rejects.toMatchObject({ code: 'no_gh' });
  }
  expect(rec.ghCalls()).toEqual([]);
  expect(rec.gitCalls()).toEqual([]); // nothing at all was started
});

test('the daemon\'s driver takes gh from DROVER_GH, and the fake, only with DROVER_TEST=1', async () => {
  record(); // the only gh on PATH is the recorder
  stub.answer('[]');
  await expect(prDriver({ DROVER_TEST: '1' }).find(work, 'main')).rejects.toMatchObject({ code: 'no_gh' });
  expect(await prDriver({ DROVER_TEST: '1', DROVER_GH: stub.path }).find(work, 'main')).toBeNull();
  expect(stub.argv()[0]).toBe('pr');
  expect(rec.ghCalls()).toEqual([]);
  expect(prDriver({ DROVER_TEST: '1', DROVER_PR: 'fake' })).toBeInstanceOf(FakePr);
  expect(prDriver({ DROVER_PR: 'fake' })).not.toBeInstanceOf(FakePr);
  // Without DROVER_TEST=1, DROVER_GH is not honoured: the gh of PATH runs (here the recorder, which prints nothing).
  await expect(prDriver({ DROVER_GH: stub.path }).find(work, 'main')).rejects.toMatchObject({ code: 'failed' });
  expect(stub.argv()).toEqual([]);
  expect(rec.ghCalls()).toHaveLength(1);
});

test('createDraft passes the title as one argument, names the repo and always --draft', async () => {
  stub.answer('https://github.com/acme/api/pull/3\n');
  expect(await pr.createDraft(work, { branch: 'feat/S-1-x', title: 'S-1: a "title"; $(id)', bodyFile })).toEqual({ url: 'https://github.com/acme/api/pull/3', number: 3 });
  expect(stub.argv()).toEqual(['pr', 'create', '--repo', 'acme/api', '--draft', '--head', 'feat/S-1-x', '--title', 'S-1: a "title"; $(id)', '--body-file', bodyFile]);
});

test.each(['', 'created\n', 'https://github.com/acme/api/pull/3\nhttps://evil.example/x\n', 'https://github.com/acme/api/pull/0\n'])('createDraft fails when gh\'s last line is no pull request link: %p', async out => {
  stub.answer(out);
  await expect(pr.createDraft(work, { branch: 'feat/S-1-x', title: 't', bodyFile })).rejects.toMatchObject({ code: 'failed', output: out });
});

test('a gh that exits non-zero fails with its output', async () => {
  stub.answer('gh: To get started with GitHub CLI, please run: gh auth login\n', 4);
  for (const call of [() => pr.find(work, 'main'), () => pr.view(work, url), () => pr.createDraft(work, { branch: 'main', title: 't', bodyFile })]) {
    await expect(call()).rejects.toMatchObject({ code: 'failed', output: expect.stringContaining('gh auth login') });
  }
  stub.answer('GraphQL: Could not resolve to a PullRequest with the number of 17. (repository.pullRequest)\n', 1);
  await expect(pr.view(work, url)).rejects.toMatchObject({ code: 'not_found' });
});

test('find asks for the open pull request of origin\'s repo and gives null when there is none', async () => { // m6, m7
  stub.answer('[]');
  expect(await pr.find(work, 'feat/S-1-x')).toBeNull();
  expect(stub.argv()).toEqual(['pr', 'list', '--repo', 'acme/api', '--head', 'feat/S-1-x', '--state', 'open', '--json', 'url,number,state,isDraft']);
  stub.answer('[{"url":"https://github.com/acme/api/pull/3","number":3,"state":"OPEN","isDraft":true}]');
  expect(await pr.find(work, 'feat/S-1-x')).toEqual({ url: 'https://github.com/acme/api/pull/3', number: 3 });
});

test('find fails on an answer that is no list of pull request links', async () => {
  for (const out of ['not json', '[{"url":"https://github.com/acme/api/pull/3/files","number":3}]', '[{"number":3}]']) {
    stub.answer(out);
    await expect(pr.find(work, 'feat/S-1-x')).rejects.toMatchObject({ code: 'failed' });
  }
});

test('find and createDraft without a remote named origin are no_remote, and gh is not started', async () => {
  sh(['git', '-C', work, 'remote', 'rename', 'origin', 'upstream']);
  await expect(pr.find(work, 'feat/S-1-x')).rejects.toMatchObject({ code: 'no_remote', message: 'no remote named origin' });
  await expect(pr.createDraft(work, { branch: 'feat/S-1-x', title: 't', bodyFile })).rejects.toMatchObject({ code: 'no_remote', message: 'no remote named origin' });
  expect(stub.argv()).toEqual([]);
});

const viewed = (over: Record<string, unknown> = {}) => JSON.stringify({
  url, number: 17, state: 'OPEN', isDraft: true, title: 'Add cart', body: 'text', headRefOid: 'H1', headRefName: 'feat/cart', baseRefName: 'main',
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci / test', status: 'COMPLETED', conclusion: 'FAILURE' }],
  comments: [{ id: 'IC_1', author: { login: 'ann' }, body: 'please rename', createdAt: '2026-11-20T10:00:00Z' }],
  reviews: [{ id: 'PRR_2', author: { login: 'bob' }, body: '', submittedAt: '2026-11-21T10:00:00Z', state: 'APPROVED' }],
  additions: 12, deletions: 3, files: [{ path: 'src/cart.ts', additions: 12, deletions: 3 }], ...over,
});

test('view reads state, head, checks and comments', async () => {
  stub.answer(viewed());
  expect(await pr.view(work, url)).toMatchObject({ state: 'open', head: 'H1', checks: 'failing', failing: ['ci / test'],
    comments: [{ id: 'IC_1', body: 'please rename' }, { id: 'PRR_2', body: '' }] });
  expect(Object.keys((await pr.view(work, url)).comments[0]!).sort()).toEqual(['at', 'author', 'body', 'id']); // no path, no line (C6)
});

test('view asks gh for the fields by the link, and gives every field of the state', async () => {
  stub.answer(viewed());
  expect(await pr.view(work, url)).toEqual({
    url, number: 17, state: 'open', draft: true, title: 'Add cart', body: 'text', head: 'H1', headRef: 'feat/cart', baseRef: 'main', checks: 'failing', failing: ['ci / test'],
    comments: [{ id: 'IC_1', author: 'ann', at: '2026-11-20T10:00:00Z', body: 'please rename' }, { id: 'PRR_2', author: 'bob', at: '2026-11-21T10:00:00Z', body: '' }],
    additions: 12, deletions: 3, files: ['src/cart.ts'],
  });
  expect(stub.argv()).toEqual(['pr', 'view', url, '--json', 'url,number,state,isDraft,title,body,headRefOid,headRefName,baseRefName,statusCheckRollup,comments,reviews,additions,deletions,files']);
});

test.each([
  [[], 'none', []],
  [[{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }, { context: 'b', state: 'SUCCESS' }, { name: 'c', status: 'COMPLETED', conclusion: 'SKIPPED' }], 'passing', []],
  [[{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'b', status: 'IN_PROGRESS', conclusion: '' }], 'pending', []],
  [[{ context: 'b', state: 'PENDING' }], 'pending', []],
  [[{ name: 'a', status: 'QUEUED' }, { context: 'b', state: 'ERROR' }, { context: 'c', state: 'FAILURE' }], 'failing', ['b', 'c']],
  [[{ name: 'a', status: 'COMPLETED', conclusion: 'TIMED_OUT' }, { name: 'b', status: 'COMPLETED', conclusion: 'CANCELLED' }, { name: 'c', status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }], 'failing', ['a', 'b', 'c']],
  [null, 'none', []],
] as const)('checks of %j are %s', async (statusCheckRollup, checks, failing) => {
  stub.answer(viewed({ statusCheckRollup }));
  expect(await pr.view(work, url)).toMatchObject({ checks, failing });
});

test('view lower-cases the state and refuses one it does not know', async () => {
  for (const [state, want] of [['MERGED', 'merged'], ['CLOSED', 'closed']] as const) {
    stub.answer(viewed({ state }));
    expect((await pr.view(work, url)).state).toBe(want);
  }
  for (const out of [viewed({ state: 'DRAFT' }), 'null', '[]', 'not json']) {
    stub.answer(out);
    await expect(pr.view(work, url)).rejects.toMatchObject({ code: 'failed' });
  }
});

test('view keeps at most 200 comments and 8 KiB of each body', async () => {
  const comments = Array.from({ length: 150 }, (_, i) => ({ id: `IC_${i}`, author: { login: 'ann' }, body: i === 0 ? 'x'.repeat(10_000) : 'c', createdAt: 't' }));
  const reviews = Array.from({ length: 150 }, (_, i) => ({ id: `PRR_${i}`, author: null, body: '', submittedAt: 't' }));
  stub.answer(viewed({ comments: [...comments, { author: { login: 'no id' }, body: 'dropped' }], reviews }));
  const got = (await pr.view(work, url)).comments;
  expect(got).toHaveLength(200);
  expect(got[0]!.body).toBe('x'.repeat(8192));
  expect(got[150]).toEqual({ id: 'PRR_0', author: '', at: 't', body: '' });
});

test.each(['http://github.com/acme/api/pull/17', 'https://github.com/acme/api/pull/17/files', '--web', 'https://github.com/acme/api/pull/17\n'])('view of %p is refused before gh runs', async u => {
  await expect(pr.view(work, u)).rejects.toMatchObject({ code: 'failed', message: 'not a pull request link' });
  expect(stub.argv()).toEqual([]);
});

test('gh missing is no_gh', async () => {
  await expect(realPr({ gh: '/nonexistent/gh' }).view(work, url)).rejects.toMatchObject({ code: 'no_gh' });
});

test('gh and git see PR_ENV only', async () => {
  process.env.AWS_SECRET_ACCESS_KEY = 'x';
  stub.answer(viewed());
  await pr.view(work, url);
  expect(stub.envNames()).not.toContain('AWS_SECRET_ACCESS_KEY');
  expect(stub.envNames()).toEqual(expect.arrayContaining(['HOME', 'PATH', 'GH_PROMPT_DISABLED', 'GIT_TERMINAL_PROMPT']));
  record();
  await pr.push(work, 'origin', 'feat/S-1-x'); // G5: a push to a local bare repository works with this environment
  expect(rec.gitEnvNames()).not.toContain('AWS_SECRET_ACCESS_KEY');
  expect(rec.gitEnvNames()).toEqual(expect.arrayContaining(['HOME', 'PATH', 'GH_NO_UPDATE_NOTIFIER', 'GIT_TERMINAL_PROMPT']));
  expect(rec.gitEnvNames().filter(n => n.startsWith('GIT_CONFIG') || n.startsWith('GITHUB') || n.startsWith('GH_TOKEN'))).toEqual([]);
});

test('the driver has no way to write on a pull request', () => {
  expect(Object.keys(realPr()).sort()).toEqual(['branchAt', 'createDraft', 'fetchHead', 'find', 'mergeBase', 'push', 'remoteHead', 'remoteUrl', 'view']);
  expect(readFileSync('src/pr/real.ts', 'utf8')).not.toMatch(/'(comment|review|merge|ready|edit|close|reopen|api)'|--force|--delete|--mirror|\+refs/);
});

test('branchAt sets a drover/review/ branch and refuses any other name', async () => { // C3
  await pr.branchAt(work, 'drover/review/api-pr-1', head);
  expect(sh(['git', '-C', work, 'rev-parse', 'refs/heads/drover/review/api-pr-1'])).toBe(head);
  await expect(pr.branchAt(work, 'main', head)).rejects.toMatchObject({ code: 'failed' });
  expect(sh(['git', '-C', work, 'rev-parse', 'refs/heads/main'])).toBe(mainBefore);
});

test('branchAt takes a full commit id only, and moves an existing review branch', async () => {
  record();
  for (const sha of ['HEAD', 'main', head.slice(0, 12), `${head}x`, '-d', '']) await expect(pr.branchAt(work, 'drover/review/api-pr-1', sha)).rejects.toMatchObject({ code: 'failed' });
  await expect(pr.branchAt(work, 'drover/reviews', head)).rejects.toMatchObject({ code: 'failed' });
  expect(rec.gitCalls()).toEqual([]);
  await pr.branchAt(work, 'drover/review/api-pr-1', mainBefore);
  await pr.branchAt(work, 'drover/review/api-pr-1', head);
  expect(sh(['git', '-C', work, 'rev-parse', 'refs/heads/drover/review/api-pr-1'])).toBe(head);
  expect(rec.gitCalls()).toEqual([['update-ref', 'refs/heads/drover/review/api-pr-1', mainBefore], ['update-ref', 'refs/heads/drover/review/api-pr-1', head]]);
});

test('fetchHead gives the commit of refs/pull/<n>/head', async () => {
  const P = r.foreign();
  sh(['git', '--git-dir', bare, 'update-ref', 'refs/pull/1/head', P]);
  expect(await pr.fetchHead(work, 'origin', 1)).toBe(P);
  expect(sh(['git', '-C', work, 'cat-file', '-t', P])).toBe('commit');
});

test('fetchHead fails for a pull request the remote does not have, and for a number that is none', async () => {
  await expect(pr.fetchHead(work, 'origin', 2)).rejects.toMatchObject({ code: 'failed', message: 'git fetch from origin failed' });
  for (const n of [0, -1, 1.5, Number.NaN]) await expect(pr.fetchHead(work, 'origin', n)).rejects.toMatchObject({ code: 'failed', message: 'not a pull request number' });
});

test('remoteUrl and remoteHead read the remote', async () => {
  expect(await pr.remoteUrl(work, 'origin')).toBe(bare);
  expect(await pr.remoteUrl(work, 'upstream')).toBeNull();
  expect(await pr.remoteHead(work, 'origin', 'main')).toBe(mainBefore);
  expect(await pr.remoteHead(work, 'origin', 'feat/S-1-x')).toBeNull();
  sh(['git', '--git-dir', bare, 'update-ref', 'refs/heads/x/main', r.foreign()]); // a branch that only ends in the name asked for
  expect(await pr.remoteHead(work, 'origin', 'main')).toBe(mainBefore);
});

test('mergeBase fetches the base branch and gives the common commit, or null', async () => {
  const theirs = r.foreign(); // a child of main's commit, on the remote only
  sh(['git', '--git-dir', bare, 'update-ref', 'refs/heads/main', theirs]);
  expect(await pr.mergeBase(work, 'origin', 'main', head)).toBe(mainBefore);
  expect(sh(['git', '-C', work, 'cat-file', '-t', theirs])).toBe('commit');
  const orphan = sh(['git', '-C', work, 'commit-tree', '-m', 'orphan', `${head}^{tree}`]);
  expect(await pr.mergeBase(work, 'origin', 'main', orphan)).toBeNull();
  await expect(pr.mergeBase(work, 'origin', 'main', 'HEAD')).rejects.toMatchObject({ code: 'failed', message: 'not a commit id' });
  await expect(pr.mergeBase(work, 'origin', 'gone', head)).rejects.toMatchObject({ code: 'failed', message: 'git fetch from origin failed' });
});

// ---- follow-up: output read apart, fetches into a ref of drover's own ----

const WARNING = 'warning: a newer gh is out\nhttps://github.com/acme/api/pull/999\n{"state":"CLOSED"}\n';

test('what gh prints on its standard error with exit 0 is not read as its answer', async () => {
  stub.answer('[{"url":"https://github.com/acme/api/pull/3","number":3,"state":"OPEN","isDraft":true}]', 0, WARNING);
  expect(await pr.find(work, 'feat/S-1-x')).toEqual({ url: 'https://github.com/acme/api/pull/3', number: 3 });
  stub.answer('[]', 0, WARNING);
  expect(await pr.find(work, 'feat/S-1-x')).toBeNull();
  stub.answer(viewed(), 0, WARNING);
  expect(await pr.view(work, url)).toMatchObject({ state: 'open', head: 'H1', checks: 'failing' });
  stub.answer('https://github.com/acme/api/pull/3\n', 0, WARNING);
  expect(await pr.createDraft(work, { branch: 'feat/S-1-x', title: 't', bodyFile })).toEqual({ url: 'https://github.com/acme/api/pull/3', number: 3 });
});

test('a failed gh still gives both of its outputs', async () => {
  stub.answer('on stdout\n', 1, 'on stderr\n');
  const e = await pr.find(work, 'main').catch(e => e);
  expect(e).toMatchObject({ code: 'failed' });
  expect(e.output).toContain('on stdout');
  expect(e.output).toContain('on stderr');
});

test('view reads an answer larger than a check\'s output limit', async () => {
  const files = Array.from({ length: 5000 }, (_, i) => ({ path: `src/a-long-folder-name/file-number-${i}.ts`, additions: 1, deletions: 0 }));
  stub.answer(viewed({ files }));
  expect((await pr.view(work, url)).files).toHaveLength(5000);
});

const refs = (dir: string) => sh(['git', '-C', dir, 'for-each-ref', '--format=%(refname)']).split('\n');

test('fetchHead does not read FETCH_HEAD, leaves no ref behind and fetches no tag or submodule', async () => {
  const P = r.foreign();
  sh(['git', '--git-dir', bare, 'update-ref', 'refs/pull/1/head', P]);
  sh(['git', '--git-dir', bare, 'update-ref', 'refs/tags/v1', P]);
  sh(['git', '-C', work, 'fetch', '-q', 'origin', 'main']); // FETCH_HEAD names main's commit, as after a fetch of the human's
  const fetchHeadFile = readFileSync(join(work, '.git', 'FETCH_HEAD'), 'utf8');
  const before = refs(work);
  record();
  expect(await pr.fetchHead(work, 'origin', 1)).toBe(P);
  expect(readFileSync(join(work, '.git', 'FETCH_HEAD'), 'utf8')).toBe(fetchHeadFile);
  expect(refs(work)).toEqual(before);
  const fetch = rec.gitCalls().find(c => c[0] === 'fetch')!;
  expect(fetch.slice(0, 5)).toEqual(['fetch', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', 'origin']);
  expect(fetch[5]).toMatch(/^refs\/pull\/1\/head:refs\/drover\/fetch\/[0-9a-f-]{36}$/);
  expect(rec.gitCalls().flat().join(' ')).not.toContain('FETCH_HEAD');
});

test('mergeBase does not read FETCH_HEAD and leaves no ref behind', async () => {
  const theirs = r.foreign();
  sh(['git', '--git-dir', bare, 'update-ref', 'refs/heads/main', theirs]);
  sh(['git', '-C', work, 'fetch', '-q', 'origin', 'refs/heads/main']);
  const orphan = sh(['git', '-C', work, 'commit-tree', '-m', 'orphan', `${head}^{tree}`]);
  writeFileSync(join(work, '.git', 'FETCH_HEAD'), `${orphan}\t\tbranch 'x' of elsewhere\n`); // what another fetch left
  const before = refs(work);
  record();
  expect(await pr.mergeBase(work, 'origin', 'main', head)).toBe(mainBefore);
  expect(refs(work)).toEqual(before);
  const fetch = rec.gitCalls().find(c => c[0] === 'fetch')!;
  expect(fetch.slice(0, 5)).toEqual(['fetch', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', 'origin']);
  expect(fetch[5]).toMatch(/^refs\/heads\/main:refs\/drover\/fetch\/[0-9a-f-]{36}$/);
  expect(rec.gitCalls().flat().join(' ')).not.toContain('FETCH_HEAD');
});

test('a fetch that fails leaves no ref behind either', async () => {
  const before = refs(work);
  await expect(pr.fetchHead(work, 'origin', 2)).rejects.toMatchObject({ code: 'failed' });
  await expect(pr.mergeBase(work, 'origin', 'gone', head)).rejects.toMatchObject({ code: 'failed' });
  expect(refs(work)).toEqual(before);
});

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clearFetchRefs, prDriver } from '../../src/daemon/main';
import { killRecordedCheck } from '../../src/engine/check';
import { dropFetchRefs } from '../../src/engine/git';
import type { PrDriver } from '../../src/pr/driver';
import { FakePr } from '../../src/pr/fake';
import { realPr } from '../../src/pr/real';
import type { Repo } from '../../src/store/repo';
import { removeTempProjects, writeTempProject } from './helpers-config';
import { isolate, restore } from './helpers-git';
import { ghStub, type PrRepos, prRepos, recorders, sh } from './helpers-pr';

/*
 * The real driver on real git: a work repository whose origin is a local bare one, and a stand-in
 * `gh`. No test here reaches a remote host or runs the `gh` of the developer's PATH: wherever a
 * `gh` could be looked up on PATH, PATH holds the recorder's folder and the system's only.
 */

const url = 'https://github.com/acme/api/pull/17';
const H1 = 'a1'.repeat(20);
const savedPath = process.env.PATH;
const savedAws = process.env.AWS_SECRET_ACCESS_KEY;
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
  if (savedAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
  else process.env.AWS_SECRET_ACCESS_KEY = savedAws;
});

test('push sends the branch and nothing else, without force', async () => {
  await pr.push(work, 'origin', 'feat/S-1-x', bare, head);
  expect(sh(['git', '--git-dir', bare, 'rev-parse', 'refs/heads/feat/S-1-x'])).toBe(head);
  expect(sh(['git', '--git-dir', bare, 'for-each-ref', '--format=%(refname)'])).toBe('refs/heads/feat/S-1-x\nrefs/heads/main');
});

test('push never sends a kept round: refs/drover/ stays on this machine, whatever the pushed commit and the repository\'s config', async () => { // Task A3
  // two kept rounds, one of them the very commit that is pushed, and a push config of the human's that names every ref
  sh(['git', '-C', work, 'update-ref', 'refs/drover/S-1/03-build/1', head]);
  sh(['git', '-C', work, 'update-ref', 'refs/drover/S-1/03-build/2', mainBefore]);
  sh(['git', '-C', work, 'config', 'remote.origin.push', 'refs/*:refs/*']);
  sh(['git', '-C', work, 'config', 'push.default', 'matching']);
  await pr.push(work, 'origin', 'feat/S-1-x', bare, head);
  expect(sh(['git', '--git-dir', bare, 'for-each-ref', '--format=%(refname)'])).toBe('refs/heads/feat/S-1-x\nrefs/heads/main');
  expect(sh(['git', '--git-dir', bare, 'for-each-ref', 'refs/drover/'])).toBe('');
  expect(sh(['git', '-C', work, 'for-each-ref', '--format=%(refname)', 'refs/drover/'])).toBe('refs/drover/S-1/03-build/1\nrefs/drover/S-1/03-build/2'); // and they are left alone here
});

test('push runs exactly git push --no-recurse-submodules --no-follow-tags <remote> <sha>:refs/heads/<b>', async () => {
  record();
  await pr.push(work, 'origin', 'feat/S-1-x', bare, head);
  expect(rec.gitCalls().filter(c => c[0] !== 'remote')).toEqual([['push', '--no-recurse-submodules', '--no-follow-tags', 'origin', `${head}:refs/heads/feat/S-1-x`]]);
});

test('a non-fast-forward push is rejected with git\'s output and the remote is unchanged', async () => {
  const theirs = r.foreign();
  sh(['git', '--git-dir', bare, 'update-ref', 'refs/heads/feat/S-1-x', theirs]);
  await expect(pr.push(work, 'origin', 'feat/S-1-x', bare, head)).rejects.toMatchObject({ code: 'rejected', message: 'git push to origin failed', output: expect.stringContaining('rejected') });
  expect(sh(['git', '--git-dir', bare, 'rev-parse', 'refs/heads/feat/S-1-x'])).toBe(theirs);
});

test('a branch name starting with a dash never reaches git', async () => {
  record();
  await expect(pr.push(work, 'origin', '--mirror', bare, head)).rejects.toMatchObject({ code: 'failed' });
  await expect(pr.push(work, '-o', 'main', bare, head)).rejects.toMatchObject({ code: 'failed' });
  expect(rec.gitCalls()).toEqual([]);
});

test.each(['-x', 'a b', 'a:b', '+main', 'a~1', 'a^', 'a*', 'a\nb', 'a;b', '$(id)', ''])('the name %p never reaches git or gh', async name => {
  record();
  for (const call of [() => pr.push(work, 'origin', name, bare, head), () => pr.push(work, name, 'main', bare, head), () => pr.remoteHead(work, 'origin', name), () => pr.remoteUrl(work, name),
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
  for (const call of [() => pr.push(work, 'origin', 'main', bare, head), () => pr.remoteHead(work, 'origin', 'main'), () => pr.fetchHead(work, 'origin', 1), () => pr.mergeBase(work, 'origin', 'main', head)]) {
    await expect(call()).rejects.toMatchObject({ code: 'test_remote', message: 'in a test, drover reaches only local repositories' });
  }
  expect(rec.gitCalls().length).toBeGreaterThan(0);
  expect(rec.gitCalls().filter(c => c[0] !== 'remote')).toEqual([]); // only `git remote get-url` ran
});

test('in a test, a remote that only pushes somewhere not local is refused too', async () => {
  sh(['git', '-C', work, 'remote', 'set-url', '--push', 'origin', 'git@github.com:acme/api.git']);
  record();
  await expect(pr.push(work, 'origin', 'main', bare, head)).rejects.toMatchObject({ code: 'test_remote' });
  expect(rec.gitCalls().filter(c => c[0] !== 'remote')).toEqual([]);
});

test('in a test, a file:// remote is local, and a remote that does not exist is no_remote', async () => {
  sh(['git', '-C', work, 'remote', 'set-url', 'origin', `file://${bare}`]);
  expect(await pr.remoteHead(work, 'origin', 'main')).toBe(mainBefore);
  await expect(pr.push(work, 'upstream', 'main', bare, head)).rejects.toMatchObject({ code: 'no_remote', message: 'no remote named upstream' });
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
  sh(['git', '-C', work, 'remote', 'set-url', 'origin', 'https://github.com/acme/api.git']); // read, never reached: the recorder is the only gh
  await expect(prDriver({ DROVER_GH: stub.path }).find(work, 'main')).rejects.toMatchObject({ code: 'failed', message: 'gh pr list gave no JSON' });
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
  stub.answer("GraphQL: Could not resolve to a Repository with the name 'acme/api'. (repository)\n", 1);
  await expect(pr.view(work, url)).rejects.toMatchObject({ code: 'not_found' });
  for (const other of ['release not found\n', 'HTTP 404: Not Found (https://api.github.com/graphql)\n', 'could not resolve to a host\n']) {
    stub.answer(other, 1);
    await expect(pr.view(work, url)).rejects.toMatchObject({ code: 'failed' });
  }
});

test('push sends the commit it was given, not whatever the branch is at by then, and takes nothing but a full commit id', async () => { // Task 4 re-review
  writeFileSync(join(work, 'later.txt'), 'later\n'); // the branch moves after the caller checked `head`
  sh(['git', '-C', work, 'add', '-A']);
  sh(['git', '-C', work, 'commit', '-q', '-m', 'later']);
  expect(sh(['git', '-C', work, 'rev-parse', 'refs/heads/feat/S-1-x'])).not.toBe(head);
  await pr.push(work, 'origin', 'feat/S-1-x', bare, head);
  expect(sh(['git', '--git-dir', bare, 'rev-parse', 'refs/heads/feat/S-1-x'])).toBe(head);
  record();
  for (const sha of ['feat/S-1-x', 'HEAD', head.slice(0, 12), `+${head}`, `${head}:refs/heads/main`, '']) {
    await expect(pr.push(work, 'origin', 'feat/S-1-x', bare, sha)).rejects.toMatchObject({ code: 'failed', message: 'not a commit id' });
  }
  expect(rec.gitCalls()).toEqual([]);
});

const OWN = '"isCrossRepository":false,"headRepositoryOwner":{"login":"Acme"}';

test('find does not take a pull request from a fork with the same branch name for the ticket\'s', async () => { // Task 4 re-review
  const fork = '{"url":"https://github.com/acme/api/pull/9","number":9,"state":"OPEN","isDraft":false,"isCrossRepository":true,"headRepositoryOwner":{"login":"mallory"}}';
  const own = `{"url":"https://github.com/acme/api/pull/3","number":3,"state":"OPEN","isDraft":true,${OWN}}`;
  stub.answer(`[${fork}]`);
  expect(await pr.find(work, 'feat/S-1-x')).toBeNull();
  stub.answer(`[${fork},${own}]`);
  expect(await pr.find(work, 'feat/S-1-x')).toEqual({ url: 'https://github.com/acme/api/pull/3', number: 3 });
  // Each alone is not enough: gh must say it is not cross-repository, and the head's owner must be origin's.
  stub.answer('[{"url":"https://github.com/acme/api/pull/9","number":9,"isCrossRepository":false,"headRepositoryOwner":{"login":"mallory"}}]');
  expect(await pr.find(work, 'feat/S-1-x')).toBeNull();
  stub.answer(`[{"url":"https://github.com/acme/api/pull/9","number":9,"headRepositoryOwner":{"login":"acme"}},${fork}]`);
  expect(await pr.find(work, 'feat/S-1-x')).toBeNull();
  // P-F5 (K8): a gh whose entries carry neither field as drover knows it is not "no pull request": it says so, so that no second one is tried.
  for (const unknown of ['[{"url":"https://github.com/acme/api/pull/9","number":9}]', '[{"url":"https://github.com/acme/api/pull/9","number":9,"isCrossRepository":"no","headRepositoryOwner":"acme"}]']) {
    stub.answer(unknown);
    await expect(pr.find(work, 'feat/S-1-x')).rejects.toMatchObject({ code: 'failed', message: 'gh pr list gave an answer drover does not know (no isCrossRepository and headRepositoryOwner of a pull request): update gh, then try again' });
  }
});

test('find asks for the open pull request of origin\'s repo and gives null when there is none', async () => { // m6, m7
  stub.answer('[]');
  expect(await pr.find(work, 'feat/S-1-x')).toBeNull();
  expect(stub.argv()).toEqual(['pr', 'list', '--repo', 'acme/api', '--head', 'feat/S-1-x', '--state', 'open', '--json', 'url,number,state,isDraft,isCrossRepository,headRepositoryOwner']);
  stub.answer(`[{"url":"https://github.com/acme/api/pull/3","number":3,"state":"OPEN","isDraft":true,${OWN}}]`);
  expect(await pr.find(work, 'feat/S-1-x')).toEqual({ url: 'https://github.com/acme/api/pull/3', number: 3 });
});

test('find fails on an answer that is no list of pull request links', async () => {
  for (const out of ['not json', `[{"url":"https://github.com/acme/api/pull/3/files","number":3,${OWN}}]`, `[{"number":3,${OWN}}]`]) {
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
  url, number: 17, state: 'OPEN', isDraft: true, title: 'Add cart', body: 'text', headRefOid: H1, headRefName: 'feat/cart', baseRefName: 'main',
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci / test', status: 'COMPLETED', conclusion: 'FAILURE' }],
  comments: [{ id: 'IC_1', author: { login: 'ann' }, body: 'please rename', createdAt: '2026-11-20T10:00:00Z' }],
  reviews: [{ id: 'PRR_2', author: { login: 'bob' }, body: '', submittedAt: '2026-11-21T10:00:00Z', state: 'APPROVED' }],
  additions: 12, deletions: 3, files: [{ path: 'src/cart.ts', additions: 12, deletions: 3 }], ...over,
});

test('view reads state, head, checks and comments', async () => {
  stub.answer(viewed());
  expect(await pr.view(work, url)).toMatchObject({ state: 'open', head: H1, checks: 'failing', failing: ['ci / test'],
    comments: [{ id: 'IC_1', body: 'please rename' }, { id: 'PRR_2', body: '' }] });
  expect(Object.keys((await pr.view(work, url)).comments[0]!).sort()).toEqual(['at', 'author', 'body', 'id']); // no path, no line (C6)
});

test('view asks gh for the fields by the link, and gives every field of the state', async () => {
  stub.answer(viewed());
  expect(await pr.view(work, url)).toEqual({
    url, number: 17, state: 'open', draft: true, title: 'Add cart', body: 'text', head: H1, headRef: 'feat/cart', baseRef: 'main', checks: 'failing', failing: ['ci / test'],
    comments: [{ id: 'IC_1', author: 'ann', at: '2026-11-20T10:00:00Z', body: 'please rename' }, { id: 'PRR_2', author: 'bob', at: '2026-11-21T10:00:00Z', body: '' }],
    additions: 12, deletions: 3, files: ['src/cart.ts'],
  });
  expect(stub.argv()).toEqual(['pr', 'view', url, '--json', 'url,number,state,isDraft,title,body,headRefOid,headRefName,baseRefName,statusCheckRollup,comments,reviews,additions,deletions,files']);
});

test('a check that says neither a state nor a status is not taken for pending: the pull request could not be read', async () => { // P-F6
  stub.answer(viewed({ statusCheckRollup: [{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'b', state: '', status: '' }] }));
  await expect(pr.view(work, url)).rejects.toMatchObject({ code: 'failed', message: 'gh pr view gave a check with neither a state nor a status' });
});

test.each([
  [[], 'none', []],
  [[{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }, { context: 'b', state: 'SUCCESS' }, { name: 'c', status: 'COMPLETED', conclusion: 'SKIPPED' }], 'passing', []],
  [[{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'b', status: 'IN_PROGRESS', conclusion: '' }], 'pending', []],
  [[{ context: 'b', state: 'PENDING' }], 'pending', []],
  [[{ name: 'a', status: 'QUEUED' }, { context: 'b', state: 'ERROR' }, { context: 'c', state: 'FAILURE' }], 'failing', ['b', 'c']],
  [[{ name: 'a', status: 'COMPLETED', conclusion: 'TIMED_OUT' }, { name: 'b', status: 'COMPLETED', conclusion: 'CANCELLED' }, { name: 'c', status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }], 'failing', ['a', 'b', 'c']],
  [null, 'none', []],
  // P-F6: a workflow that could not start has ended badly; a gh that prints every field gives a check run an empty `state`
  [[{ name: 'a', status: 'COMPLETED', conclusion: 'STARTUP_FAILURE' }], 'failing', ['a']],
  [[{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS', state: '' }, { context: 'b', state: 'SUCCESS', status: '' }], 'passing', []],
  [[{ name: 'a', status: 'IN_PROGRESS', conclusion: '', state: '' }], 'pending', []],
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

test('view keeps the newest 200 comments and reviews, in the order of their times, and 8 KiB of each body', async () => {
  const at = (i: number) => `2026-11-${String(1 + Math.floor(i / 24)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00Z`;
  // 150 comments at the even hours, 150 reviews at the odd ones, each list given newest first.
  const comments = Array.from({ length: 150 }, (_, i) => ({ id: `IC_${i}`, author: { login: 'ann' }, body: i === 149 ? 'é'.repeat(5000) : 'c', createdAt: at(2 * i) })).reverse();
  const reviews = Array.from({ length: 150 }, (_, i) => ({ id: `PRR_${i}`, author: null, body: '', submittedAt: at(2 * i + 1) })).reverse();
  stub.answer(viewed({ comments: [...comments, { author: { login: 'no id' }, body: 'dropped', createdAt: at(299) }], reviews }));
  const got = (await pr.view(work, url)).comments;
  expect(got).toHaveLength(200);
  expect(got.map(c => c.id).slice(0, 3)).toEqual(['IC_50', 'PRR_50', 'IC_51']); // the 100 oldest are left out
  expect(got.at(-1)).toEqual({ id: 'PRR_149', author: '', at: at(299), body: '' });
  expect(got.at(-2)!.body).toBe('é'.repeat(4096)); // 8192 bytes, cut between characters
  expect([...got].sort((a, b) => (a.at < b.at ? -1 : 1))).toEqual(got);
});

test('view caps everything it keeps of a pull request', async () => {
  const long = 'x'.repeat(100_000);
  stub.answer(viewed({
    title: long, body: long, headRefName: long, baseRefName: long,
    statusCheckRollup: [...Array.from({ length: 150 }, (_, i) => ({ name: `${i}-${long}`, status: 'COMPLETED', conclusion: 'FAILURE' })), { status: 'COMPLETED', conclusion: 'FAILURE' }],
    comments: [{ id: long, author: { login: long }, body: 'b', createdAt: long }], reviews: [],
    files: [...Array.from({ length: 3500 }, (_, i) => ({ path: `f${i}` })), { path: long }],
  }));
  const got = await pr.view(work, url);
  expect([got.title.length, got.body.length, got.headRef.length, got.baseRef.length]).toEqual([1024, 65536, 255, 255]);
  expect(got.checks).toBe('failing');
  expect(got.failing).toHaveLength(100);
  expect(got.failing[0]).toHaveLength(200);
  expect(got.comments[0]).toMatchObject({ id: 'x'.repeat(100), author: 'x'.repeat(100), at: 'x'.repeat(100) });
  expect(got.files).toHaveLength(3000);
  stub.answer(viewed({ files: [{ path: long }] }));
  expect((await pr.view(work, url)).files[0]).toHaveLength(4096);
});

test('a check that failed without a name still fails the checks', async () => {
  stub.answer(viewed({ statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }));
  expect(await pr.view(work, url)).toMatchObject({ checks: 'failing', failing: [] });
});

test.each(['H1', '', 'a'.repeat(39), 'a'.repeat(65), 'A'.repeat(40), `${'a'.repeat(40)}\n`, '--upload-pack=x'])('view refuses the head %p', async headRefOid => {
  stub.answer(viewed({ headRefOid }));
  await expect(pr.view(work, url)).rejects.toMatchObject({ code: 'failed', message: 'gh pr view gave no head commit' });
});

test('view takes a 64 character head', async () => {
  stub.answer(viewed({ headRefOid: 'b'.repeat(64) }));
  expect((await pr.view(work, url)).head).toBe('b'.repeat(64));
});

test.each(['http://github.com/acme/api/pull/17', 'https://github.com/acme/api/pull/17/files', '--web', 'https://github.com/acme/api/pull/17\n'])('view of %p is refused before gh runs', async u => {
  await expect(pr.view(work, u)).rejects.toMatchObject({ code: 'failed', message: 'not a pull request link' });
  expect(stub.argv()).toEqual([]);
});

test('gh missing is no_gh', async () => {
  sh(['git', '-C', work, 'remote', 'set-url', 'origin', 'https://github.com/acme/api.git']); // outside a test origin must be on github.com; nothing reaches it
  await expect(realPr({ gh: '/nonexistent/gh' }).view(work, url)).rejects.toMatchObject({ code: 'no_gh' });
});

test('gh and git see PR_ENV only', async () => {
  process.env.AWS_SECRET_ACCESS_KEY = 'x';
  stub.answer(viewed());
  await pr.view(work, url);
  expect(stub.envNames()).not.toContain('AWS_SECRET_ACCESS_KEY');
  expect(stub.envNames()).toEqual(expect.arrayContaining(['HOME', 'PATH', 'GH_PROMPT_DISABLED', 'GIT_TERMINAL_PROMPT']));
  record();
  await pr.push(work, 'origin', 'feat/S-1-x', bare, head); // G5: a push to a local bare repository works with this environment
  expect(rec.gitEnvNames()).not.toContain('AWS_SECRET_ACCESS_KEY');
  expect(rec.gitEnvNames()).toEqual(expect.arrayContaining(['HOME', 'PATH', 'GH_NO_UPDATE_NOTIFIER', 'GIT_TERMINAL_PROMPT']));
  expect(rec.gitEnvNames().filter(n => n.startsWith('GIT_CONFIG') || n.startsWith('GITHUB') || n.startsWith('GH_TOKEN'))).toEqual([]);
});

test('the driver has no way to write on a pull request', () => {
  expect(Object.keys(realPr()).sort()).toEqual(['branchAt', 'createDraft', 'fetchHead', 'find', 'hosted', 'mergeBase', 'push', 'remoteHead', 'remoteUrl', 'view']);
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
  stub.answer(`[{"url":"https://github.com/acme/api/pull/3","number":3,"state":"OPEN","isDraft":true,${OWN}}]`, 0, WARNING);
  expect(await pr.find(work, 'feat/S-1-x')).toEqual({ url: 'https://github.com/acme/api/pull/3', number: 3 });
  stub.answer('[]', 0, WARNING);
  expect(await pr.find(work, 'feat/S-1-x')).toBeNull();
  stub.answer(viewed(), 0, WARNING);
  expect(await pr.view(work, url)).toMatchObject({ state: 'open', head: H1, checks: 'failing' });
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
  const files = Array.from({ length: 3000 }, (_, i) => ({ path: `src/a-long-folder-name/file-number-${i}.ts`, additions: 1, deletions: 0 }));
  stub.answer(viewed({ files }));
  expect(JSON.stringify(files).length).toBeGreaterThan(3 * 65536);
  expect((await pr.view(work, url)).files).toHaveLength(3000);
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
  expect(fetch.slice(0, 6)).toEqual(['fetch', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin']);
  expect(fetch[6]).toMatch(/^refs\/pull\/1\/head:refs\/drover-fetch\/[0-9a-f-]{36}$/);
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
  expect(fetch.slice(0, 6)).toEqual(['fetch', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin']);
  expect(fetch[6]).toMatch(/^refs\/heads\/main:refs\/drover-fetch\/[0-9a-f-]{36}$/);
  expect(rec.gitCalls().flat().join(' ')).not.toContain('FETCH_HEAD');
});

test('a fetch that fails leaves no ref behind either', async () => {
  const before = refs(work);
  await expect(pr.fetchHead(work, 'origin', 2)).rejects.toMatchObject({ code: 'failed' });
  await expect(pr.mergeBase(work, 'origin', 'gone', head)).rejects.toMatchObject({ code: 'failed' });
  expect(refs(work)).toEqual(before);
});

// ---- fix round 1 ----

test('push takes no tag along, whatever push.followTags says', async () => { // I1
  sh(['git', '-C', work, 'config', 'push.followTags', 'true']);
  sh(['git', '-C', work, 'tag', '-a', 'v9', '-m', 'v9', head]);
  await pr.push(work, 'origin', 'feat/S-1-x', bare, head);
  expect(sh(['git', '--git-dir', bare, 'for-each-ref', '--format=%(refname)'])).toBe('refs/heads/feat/S-1-x\nrefs/heads/main');
});

test.each([
  ['a push URL of its own', (other: string) => [['remote', 'set-url', '--push', 'origin', other]]],
  ['a second URL', (other: string) => [['remote', 'set-url', '--add', 'origin', other]]],
  ['a pushInsteadOf rewrite', (other: string) => [['config', `url.${other}.pushInsteadOf`, bare]]],
] as const)('a remote with %s is refused and nothing is sent', async (_what, config) => { // I2
  const other = join(r.root, 'other.git');
  sh(['git', 'init', '-q', '--bare', '-b', 'main', other]);
  for (const args of config(other)) sh(['git', '-C', work, ...args]);
  expect(await pr.remoteUrl(work, 'origin')).toBe(bare); // what a gate would have shown
  record();
  await expect(pr.push(work, 'origin', 'feat/S-1-x', bare, head)).rejects.toMatchObject({ code: 'remote_changed', message: 'the remote pushes somewhere else than it fetches from' });
  expect(rec.gitCalls().filter(c => c[0] !== 'remote')).toEqual([]);
  expect(sh(['git', '--git-dir', other, 'for-each-ref'])).toBe('');
  expect(sh(['git', '--git-dir', bare, 'for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main');
});

test('push refuses a remote whose URL is not the one expected, and sends nothing', async () => { // I2, m10
  const other = join(r.root, 'other.git');
  sh(['git', 'init', '-q', '--bare', '-b', 'main', other]);
  sh(['git', '-C', work, 'remote', 'set-url', 'origin', other]); // changed since the gate
  record();
  for (const expected of [bare, '', `${other}/`]) {
    await expect(pr.push(work, 'origin', 'feat/S-1-x', expected, head)).rejects.toMatchObject({ code: 'remote_changed', message: 'the remote is not the one that was approved' });
  }
  expect(rec.gitCalls().filter(c => c[0] !== 'remote')).toEqual([]);
  expect(sh(['git', '--git-dir', other, 'for-each-ref'])).toBe('');
});

test('a push that does not end in time is unsure, not rejected', async () => { // ruling 10
  writeFileSync(join(work, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nsleep 20\n', { mode: 0o755 });
  const quick = realPr({ gh: stub.path, test: true, timeoutMs: 500 });
  await expect(quick.push(work, 'origin', 'feat/S-1-x', bare, head)).rejects.toMatchObject({ code: 'unsure', message: 'git push to origin did not end in time', output: expect.stringContaining('[check timed out]') });
});

test('a remote whose URL could not be read in time is a failure, not "no such remote"', async () => {
  const slow = join(r.root, 'slow');
  mkdirSync(slow);
  writeFileSync(join(slow, 'git'), '#!/bin/sh\nsleep 20\n', { mode: 0o755 });
  process.env.PATH = `${slow}:/usr/bin:/bin`;
  await expect(realPr({ test: true, timeoutMs: 300 }).remoteUrl(work, 'origin')).rejects.toMatchObject({ code: 'failed', message: 'the URL of origin could not be read in time' });
});

test('a push and a gh run record their process group while they run, so a later daemon can end them', async () => { // Task 4 review, Minor 4
  const file = join(r.root, 'ctl', 'check.pgid');
  const recorded = async () => {
    for (let i = 0; i < 500 && !existsSync(file); i++) await Bun.sleep(10);
    expect(readFileSync(file, 'utf8')).toMatch(/^\d+ \S/);
  };
  writeFileSync(join(work, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nsleep 20\n', { mode: 0o755 });
  const pushing = pr.push(work, 'origin', 'feat/S-1-x', bare, head, file).catch(e => e);
  await recorded();
  killRecordedCheck(file);
  expect(await pushing).toMatchObject({ code: 'rejected' });
  expect(existsSync(file)).toBe(false);
  expect(sh(['git', '--git-dir', bare, 'for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main'); // it had not arrived
  const slow = join(r.root, 'slow-gh');
  writeFileSync(slow, '#!/bin/sh\nsleep 20\n', { mode: 0o755 });
  const looking = realPr({ gh: slow, test: true }).find(work, 'feat/S-1-x', file).catch(e => e);
  await recorded();
  killRecordedCheck(file);
  expect(await looking).toMatchObject({ code: 'failed' });
  const creating = realPr({ gh: slow, test: true }).createDraft(work, { branch: 'feat/S-1-x', title: 't', bodyFile, pgidFile: file }).catch(e => e);
  await recorded();
  killRecordedCheck(file);
  expect(await creating).toMatchObject({ code: 'failed' });
});

test('a remote is a name the repository has, never a path or a URL', async () => { // ruling 4
  record();
  const path = '../acme/api.git'; // the bare repository, as git would take it
  for (const call of [() => pr.push(work, path, 'feat/S-1-x', bare, head), () => pr.remoteHead(work, path, 'main'), () => pr.fetchHead(work, path, 1), () => pr.mergeBase(work, path, 'main', head)]) {
    await expect(call()).rejects.toMatchObject({ code: 'no_remote', message: `no remote named ${path}` });
  }
  expect(rec.gitCalls().filter(c => c.join(' ') !== 'remote')).toEqual([]); // only the list of remotes was read
  expect(sh(['git', '--git-dir', bare, 'for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main');
});

test('a linked worktree, or any folder that is not a main checkout, is refused before anything runs', async () => { // ruling 5
  const linked = join(r.root, 'linked');
  sh(['git', '-C', work, 'worktree', 'add', '-q', '-b', 'feat/other', linked]);
  mkdirSync(join(work, 'sub'));
  mkdirSync(join(work, 'hollow', '.git'), { recursive: true }); // an empty `.git` folder: git would walk up to the repository above it
  record();
  for (const dir of [linked, join(work, 'sub'), join(work, 'hollow'), bare, join(r.root, 'nothing')]) {
    for (const call of [() => pr.remoteUrl(dir, 'origin'), () => pr.remoteHead(dir, 'origin', 'main'), () => pr.push(dir, 'origin', 'feat/other', bare, head), () => pr.fetchHead(dir, 'origin', 1),
      () => pr.mergeBase(dir, 'origin', 'main', head), () => pr.branchAt(dir, 'drover/review/x', head), () => pr.find(dir, 'main'), () => pr.view(dir, url),
      () => pr.createDraft(dir, { branch: 'main', title: 't', bodyFile })]) {
      await expect(call()).rejects.toMatchObject({ code: 'failed', message: 'not the main checkout of a repository' });
    }
  }
  expect(rec.gitCalls()).toEqual([]);
  expect(stub.argv()).toEqual([]);
});

const NOT_GITHUB = 'origin is not on github.com: pull requests on another host are not supported yet';

test.each(['https://gitlab.com/acme/api.git', 'git@github.example.com:acme/api.git', 'https://github.com.evil.io/acme/api.git', 'https://github.com@evil.io/acme/api.git',
  'ssh://git@ghe.corp:22/acme/api.git', 'evil.io:x@github.com:a/b', 'github.com/a/b', 'https://evil.io\\@github.com/a/b'])('an origin at %p is refused for gh, which is not started', async origin => { // ruling 6
  sh(['git', '-C', work, 'remote', 'set-url', 'origin', origin]);
  for (const call of [() => pr.find(work, 'main'), () => pr.view(work, url), () => pr.createDraft(work, { branch: 'main', title: 't', bodyFile })]) {
    await expect(call()).rejects.toMatchObject({ code: 'failed', message: NOT_GITHUB });
  }
  expect(stub.argv()).toEqual([]);
});

test('outside a test a local origin is not github.com either', async () => {
  await expect(realPr({ gh: stub.path }).find(work, 'main')).rejects.toMatchObject({ code: 'failed', message: NOT_GITHUB });
  expect(stub.argv()).toEqual([]);
});

test.each(['https://github.com/acme/api.git', 'git@github.com:acme/api.git', 'ssh://git@github.com/acme/api.git', 'https://GitHub.com/acme/api', 'https://user@github.com:443/acme/api.git'])(
  'an origin at %p is on github.com', async origin => {
    sh(['git', '-C', work, 'remote', 'set-url', 'origin', origin]);
    stub.answer('[]');
    expect(await realPr({ gh: stub.path }).find(work, 'main')).toBeNull(); // the stand-in gh; nothing is reached
    expect(stub.argv().slice(0, 4)).toEqual(['pr', 'list', '--repo', 'acme/api']);
  });

test('a fetch does not move the human\'s tracking refs', async () => { // I3, --refmap=
  expect(sh(['git', '-C', work, 'rev-parse', 'refs/remotes/origin/main'])).toBe(mainBefore);
  sh(['git', '--git-dir', bare, 'update-ref', 'refs/heads/main', r.foreign()]);
  expect(await pr.mergeBase(work, 'origin', 'main', head)).toBe(mainBefore);
  expect(sh(['git', '-C', work, 'rev-parse', 'refs/remotes/origin/main'])).toBe(mainBefore);
});

test('stray fetch refs are removed at a daemon\'s start, without a hook, and nothing else is', async () => { // I3
  sh(['git', '-C', work, 'update-ref', 'refs/drover-fetch/11111111-1111-4111-8111-111111111111', head]);
  sh(['git', '-C', work, 'update-ref', 'refs/drover-fetch/22222222-2222-4222-8222-222222222222', mainBefore]);
  sh(['git', '-C', work, 'update-ref', 'refs/drover/S-1/03-build/1', head]);
  const marker = join(r.root, 'hook-ran');
  writeFileSync(join(work, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o755 });
  expect(await dropFetchRefs(work)).toBe(true);
  expect(existsSync(marker)).toBe(false);
  expect(refs(work)).toEqual(['refs/drover/S-1/03-build/1', 'refs/heads/feat/S-1-x', 'refs/heads/main', 'refs/remotes/origin/main']);
  expect(await dropFetchRefs(work)).toBe(true); // none left: nothing to do
  expect(await dropFetchRefs(join(r.root, 'nothing'))).toBe(false);
});

test('the start clears every repository of every registered project, and a failure is logged, never thrown', async () => {
  const good = writeTempProject({});
  const broken = join(r.root, 'no-config');
  const repo = { listProjects: () => [{ name: 'shop', path: good }, { name: 'gone', path: broken }] } as unknown as Repo;
  const asked: string[] = [];
  const logged: string[] = [];
  await clearFetchRefs(repo, async main => {
    asked.push(main);
    if (main.endsWith('/web')) throw new Error('boom');
    return !main.endsWith('/api');
  }, line => logged.push(line));
  expect(asked).toEqual([join(good, 'repos/api'), join(good, 'repos/web')]);
  expect(logged).toHaveLength(3);
  expect(logged[0]).toBe(`warning: refs/drover-fetch/* could not be cleared in ${asked[0]}`);
  expect(logged[1]).toBe('warning: refs/drover-fetch/* could not be cleared for project shop: boom');
  expect(logged[2]).toStartWith('warning: refs/drover-fetch/* could not be cleared for project gone: ');
  removeTempProjects();
});

test('only the driver starts gh', () => { // ruling 11
  const STARTS = /Bun\.spawn|spawnSync|runGroup\(|child_process|Bun\.\$|\bexec(Sync|File|FileSync)\(/; // what starts a process
  const files = [...new Bun.Glob('**/*.ts').scanSync('src')].map(f => ({ f, text: readFileSync(`src/${f}`, 'utf8') }));
  // gh as a program is the word as a whole string. The policy's list of tools an agent may not run names it too, and starts nothing.
  expect(files.filter(x => /['"]gh['"]/.test(x.text)).map(x => x.f).sort()).toEqual(['policy/never.ts', 'pr/real.ts']);
  expect(files.find(x => x.f === 'policy/never.ts')!.text).not.toMatch(STARTS);
  // And nowhere is gh the first word of a program list or of a command given as text.
  expect(files.filter(x => x.text.split('\n').some(l => STARTS.test(l) && /[[(`]\s*['"`]gh\b/.test(l))).map(x => x.f)).toEqual([]);
  const source = files.find(x => x.f === 'pr/real.ts')!.text.split('\n');
  expect(source.filter(l => /['"]gh['"]/.test(l))).toEqual(["    const bin = o.gh ?? 'gh';"]);
  expect(source.filter(l => l.includes('runGroup(['))).toHaveLength(2); // one for git, one for gh
  expect(source.filter(l => /Bun\.spawn|spawnSync|child_process/.test(l))).toEqual([]);
});

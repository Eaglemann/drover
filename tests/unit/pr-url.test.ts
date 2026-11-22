import { expect, test } from 'bun:test';
import { parsePrUrl, PrError, type PrState, slugOf } from '../../src/pr/driver';
import { FakePr } from '../../src/pr/fake';

test('the canonical link is parsed', () => expect(parsePrUrl('https://github.com/acme/api/pull/17')).toEqual({ owner: 'acme', repo: 'api', number: 17 }));

test.each(['http://github.com/acme/api/pull/17', 'https://github.com.evil.io/acme/api/pull/17', 'https://x@github.com/acme/api/pull/17',
  'https://github.com/acme/api/pull/17/files', 'https://github.com/acme/api/pull/17#issuecomment-1', 'https://github.com/acme/api/pull/17?w=1',
  'https://github.com/acme/api/pull/0', 'https://github.com/acme/api/pull/12345678901234567890', 'https://github.com/acme/../pull/1',
  'https://github.com/acme/api/pull/17\nrm -rf', ' https://github.com/acme/api/pull/17', 'https://GITHUB.com/acme/api/pull/17',
  'https://github.com/acme/api/pull/17\n', 'https://github.com/acme/./pull/1', 'https://github.com/-acme/api/pull/1', ''])('%p is refused', u => expect(parsePrUrl(u)).toBeNull());

test.each([['https://github.com/acme/api.git', 'acme/api'], ['git@github.com:acme/api.git', 'acme/api'], ['/tmp/r/acme/api.git/', 'acme/api'], ['git@github.com:Acme/API.git', 'Acme/API'],
  ['file:///tmp/r/acme/api.git', 'acme/api'], ['api', null], ['', null]])('slugOf %p', (u, s) => expect(slugOf(u)).toBe(s));

const open = (url: string, number: number, over: Partial<PrState> = {}): PrState => ({
  url, number, state: 'open', draft: true, title: 't', body: '', head: 'H1', headRef: 'feat/x', baseRef: 'main',
  checks: 'none', failing: [], comments: [], additions: 0, deletions: 0, files: [], ...over,
});

test('the fake records every call and answers from what it holds', async () => {
  const pr = new FakePr();
  pr.remotes = { '/api': '/r/acme/api.git', '/web': null };
  pr.heads = { '/api': { 'feat/x': 'H1' }, '/web': { 'feat/x': 'H2' } };
  expect(await pr.remoteUrl('/api', 'origin')).toBe('/r/acme/api.git');
  expect(await pr.remoteUrl('/web', 'origin')).toBeNull();
  expect(await pr.remoteHead('/api', 'origin', 'feat/x')).toBe('H1');
  expect(await pr.remoteHead('/api', 'origin', 'other')).toBeNull();
  expect(await pr.remoteHead('/web', 'origin', 'feat/x')).toBe('H2'); // by repository and branch
  await pr.push('/api', 'origin', 'feat/x', '/r/acme/api.git', 'H1');
  expect(await pr.find('/api', 'feat/x')).toBeNull();
  const made = await pr.createDraft('/api', { branch: 'feat/x', title: 'S-1: x', bodyFile: '/b.md' });
  expect(made).toEqual({ url: 'https://github.com/acme/api/pull/1', number: 1 });
  expect(await pr.find('/api', 'feat/x')).toEqual(made);
  expect(await pr.view('/api', made.url)).toMatchObject({ state: 'open', draft: true, title: 'S-1: x', head: 'H1', headRef: 'feat/x' });
  expect(await pr.fetchHead('/api', 'origin', 1)).toBe('H1');
  expect(await pr.mergeBase('/api', 'origin', 'main', 'H1')).toBe('BASE');
  pr.mergeBaseOf = null;
  expect(await pr.mergeBase('/api', 'origin', 'main', 'H1')).toBeNull();
  await pr.branchAt('/api', 'drover/review/api-pr-1', 'H1');
  expect(pr.calls.map(c => c.method)).toEqual(['remoteUrl', 'remoteUrl', 'remoteHead', 'remoteHead', 'remoteHead', 'push', 'find', 'createDraft', 'find', 'view', 'fetchHead', 'mergeBase', 'mergeBase', 'branchAt']);
  expect(pr.calls[5]!.args).toEqual(['/api', 'origin', 'feat/x', '/r/acme/api.git', 'H1']);
  expect(pr.calls[7]!.args).toEqual(['/api', { branch: 'feat/x', title: 'S-1: x', bodyFile: '/b.md' }]);
  expect(pr.calls.at(-1)!.args).toEqual(['/api', 'drover/review/api-pr-1', 'H1']);
});

test('the fake finds only an open pull request of that repository and branch', async () => {
  const pr = new FakePr();
  pr.remotes = { '/api': 'git@github.com:Acme/api.git', '/web': '/r/acme/web.git', '/none': null };
  const api = 'https://github.com/acme/api/pull/7';
  pr.prs[api] = open(api, 7);
  expect(await pr.find('/api', 'feat/x')).toEqual({ url: api, number: 7 }); // the owner's case does not matter
  expect(await pr.find('/api', 'feat/y')).toBeNull();
  expect(await pr.find('/web', 'feat/x')).toBeNull();
  pr.prs[api]!.state = 'merged';
  expect(await pr.find('/api', 'feat/x')).toBeNull();
  await expect(pr.find('/none', 'feat/x')).rejects.toMatchObject({ code: 'no_remote' });
  await expect(pr.createDraft('/none', { branch: 'feat/x', title: 't', bodyFile: '/b.md' })).rejects.toMatchObject({ code: 'no_remote' });
  await expect(pr.view('/api', 'https://github.com/acme/api/pull/8')).rejects.toMatchObject({ code: 'not_found' });
  await expect(pr.fetchHead('/api', 'origin', 8)).rejects.toMatchObject({ code: 'not_found' });
});

test('what the fake gives of a pull request is a copy', async () => {
  const pr = new FakePr();
  const url = 'https://github.com/acme/api/pull/7';
  pr.prs[url] = open(url, 7);
  (await pr.view('/api', url)).failing.push('x');
  expect(pr.prs[url]!.failing).toEqual([]);
});

test('failNext fails the next call of that method only, and the call is still recorded', async () => {
  const pr = new FakePr();
  pr.remotes = { '/api': '/r' };
  pr.failNext('push', new PrError('rejected', 'git push to origin failed', '! [rejected] (non-fast-forward)'));
  await pr.remoteHead('/api', 'origin', 'main');
  await expect(pr.push('/api', 'origin', 'main', '/r', 'H1')).rejects.toMatchObject({ code: 'rejected', output: '! [rejected] (non-fast-forward)' });
  await pr.push('/api', 'origin', 'main', '/r', 'H1');
  expect(pr.calls.filter(c => c.method === 'push')).toHaveLength(2);
});

test('hold makes the next call of that method wait until it is released', async () => {
  const pr = new FakePr();
  pr.remotes = { '/api': '/r' };
  const release = pr.hold('push');
  let ended = false;
  const pushing = pr.push('/api', 'origin', 'main', '/r', 'H1').then(() => (ended = true));
  await pr.remoteHead('/api', 'origin', 'main'); // another method goes through
  await new Promise(r => setTimeout(r, 20));
  expect(ended).toBe(false);
  expect(pr.calls.map(c => c.method)).toEqual(['push', 'remoteHead']);
  release();
  await pushing;
  expect(ended).toBe(true);
  await pr.push('/api', 'origin', 'main', '/r', 'H1'); // only the one call was held
});

test('the fake refuses a push when origin is not the URL expected, and numbers a new pull request past the ones it holds', async () => {
  const pr = new FakePr();
  pr.remotes = { '/api': '/r/evil/api.git', '/none': null };
  await expect(pr.push('/api', 'origin', 'feat/x', '/r/acme/api.git', 'H1')).rejects.toMatchObject({ code: 'remote_changed' });
  await expect(pr.push('/none', 'origin', 'feat/x', '/r/acme/api.git', 'H1')).rejects.toMatchObject({ code: 'remote_changed' });
  expect(pr.calls.filter(c => c.method === 'push')).toHaveLength(2);
  const held = 'https://github.com/evil/api/pull/7';
  pr.prs[held] = open(held, 7);
  expect(await pr.createDraft('/api', { branch: 'feat/y', title: 't', bodyFile: '/b.md' })).toEqual({ url: 'https://github.com/evil/api/pull/8', number: 8 });
});

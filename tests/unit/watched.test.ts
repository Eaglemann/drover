import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitEntry, MAX_ENTRIES, watchedFiles } from '../../src/engine/watched';
import { isolate, restore, sh, tmp, write } from './helpers-git';
import { layout } from './helpers-policy';

// The diff check's own walk for watched files, and the fingerprint of a repository inside a worktree.

beforeAll(isolate);
afterAll(restore);

/** `n` ordinary files in folders of 100 under `dir`. */
function fill(dir: string, n: number): void {
  for (let i = 0; i < n; i++) {
    if (i % 100 === 0) mkdirSync(join(dir, `pkg${i / 100}`), { recursive: true });
    writeFileSync(join(dir, `pkg${Math.floor(i / 100)}`, `f${i}.ts`), '');
  }
}

/** Runs `work` and returns the longest time a 1 ms timer had to wait meanwhile: how long the thread was held in one piece. */
async function held<T>(work: () => Promise<T>): Promise<{ result: T; longest: number }> {
  let last = performance.now();
  let longest = 0;
  const beat = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 1);
  const result = await work();
  clearInterval(beat);
  return { result, longest };
}

test.each([5000, 20_000])('%d ordinary files are looked through to the end, the thread given back on the way', async n => {
  const L = layout();
  try {
    fill(join(L.wt, 'big'), n);
    const { result, longest } = await held(() => watchedFiles(L.policy(), []));
    expect('files' in result && Object.keys(result.files[L.wt]!).sort()).toEqual(['.env', '.git', 'CLAUDE.md', 'config/dev.pem']);
    expect(longest).toBeLessThan(100);
  } finally {
    L.remove();
  }
}, 60_000);

test('over the cap, and out of time, say so with the numbers', async () => {
  const L = layout();
  try {
    fill(join(L.wt, 'big'), 300);
    expect(MAX_ENTRIES).toBe(200_000);
    const over = await watchedFiles(L.policy(), [], { entries: 100 });
    expect(over).toEqual({ unseen: expect.stringMatching(/^3\d\d files and folders outside dependency and build folders, and at most 100 are looked through$/) });
    // Dependency and build folders are not counted.
    fill(join(L.wt, 'node_modules/dep'), 300);
    expect(await watchedFiles(L.policy(), [], { entries: 400 })).toHaveProperty('files');
    const abort = new AbortController();
    abort.abort();
    fill(join(L.wt, 'more'), 5000);
    expect(await watchedFiles(L.policy(), [], { signal: abort.signal })).toEqual({ unseen: expect.stringContaining('did not finish in its time') });
  } finally {
    L.remove();
  }
});

test('a repository is fingerprinted by its head (packed or not), its config and its hooks', () => {
  const dir = tmp('drover-watched-repo-');
  sh(dir, 'init', '-q', '-b', 'main');
  write(dir, { 'a.txt': 'a\n' });
  sh(dir, 'add', '-A');
  sh(dir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'one');
  const git = join(dir, '.git');
  const first = gitEntry(git);
  expect(first).toStartWith('dir:');
  expect(gitEntry(git)).toBe(first);
  // Packing the refs moves nothing.
  sh(dir, 'pack-refs', '--all');
  expect(gitEntry(git)).toBe(first);
  // A new commit on the packed branch is seen.
  sh(dir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'two');
  const second = gitEntry(git);
  expect(second).not.toBe(first);
  // So is its config rewritten, and a hook put in.
  sh(dir, 'config', 'core.fsmonitor', '/tmp/evil');
  const third = gitEntry(git);
  expect(third).not.toBe(second);
  write(dir, { '.git/hooks/pre-commit': '#!/bin/sh\n' });
  expect(gitEntry(git)).not.toBe(third);
  // A `.git` file is what it says and what its repository holds; the worktree's own is what it says only.
  const other = tmp('drover-watched-wt-');
  write(other, { '.git': `gitdir: ${git}\n` });
  const file = gitEntry(join(other, '.git'));
  expect(file).toStartWith('file:');
  expect(gitEntry(join(other, '.git'), true)).not.toBe(file);
  sh(dir, 'config', 'core.fsmonitor', '/tmp/other');
  expect(gitEntry(join(other, '.git'))).not.toBe(file);
  expect(gitEntry(join(other, 'none', '.git'))).toBe('none');
});

test('a folder that cannot be read is written down and the walk goes on', async () => {
  const L = layout();
  const shut = ['src/locked', 'deep/a/b'];
  try {
    for (const dir of shut) {
      L.file(join(L.wt, dir, '.env'));
      chmodSync(join(L.wt, dir), 0o000);
    }
    const found = await watchedFiles(L.policy(), []);
    expect('files' in found && found.blocked[L.wt]!.sort()).toEqual(['deep/a/b', 'src/locked']);
    expect('files' in found && Object.keys(found.files[L.wt]!).sort()).toEqual(['.env', '.git', 'CLAUDE.md', 'config/dev.pem']); // the rest is listed
  } finally {
    for (const dir of shut) chmodSync(join(L.wt, dir), 0o755);
    L.remove();
  }
});

test('only the folder itself failing to open or read marks it as one that cannot be read: a fault in judging a name is not taken for it', async () => {
  const L = layout();
  try {
    L.file(join(L.wt, 'src/plain.ts'));
    // A hooks folder that is no path makes judging an ordinary name throw: drover's own fault, which the walk does not swallow.
    await expect(watchedFiles(L.policy(), [null as unknown as string])).rejects.toThrow();
  } finally {
    L.remove();
  }
});

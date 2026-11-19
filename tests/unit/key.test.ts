import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureKey, keyPath, readKey } from '../../src/daemon/key';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'drover-key-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('keyPath is human.key in the state directory', () => expect(keyPath(dir)).toBe(join(dir, 'human.key')));

test('ensureKey creates a 0600 file once', () => {
  const k = ensureKey(dir);
  expect(k).toMatch(/^[0-9a-f]{64}$/);
  expect(statSync(keyPath(dir)).mode & 0o777).toBe(0o600);
  expect(ensureKey(dir)).toBe(k);
  expect(readFileSync(keyPath(dir), 'utf8')).toBe(k);
});

test('two state directories get different keys', () => {
  const other = mkdtempSync(join(tmpdir(), 'drover-key-'));
  try {
    expect(ensureKey(other)).not.toBe(ensureKey(dir));
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('ensureKey refuses a key file that is not 64 hex digits, without printing its contents', () => {
  for (const content of ['', 'secret-guessable', 'A'.repeat(64), `${'a'.repeat(64)}\n`]) {
    writeFileSync(keyPath(dir), content, { mode: 0o600 });
    expect(() => ensureKey(dir)).toThrow(`${keyPath(dir)} is not a drover key; remove it and start the daemon again`);
    expect(readFileSync(keyPath(dir), 'utf8')).toBe(content); // never overwritten
  }
});

test('readKey returns the file as it is, or null when there is none', () => {
  expect(readKey(dir)).toBeNull();
  const k = ensureKey(dir);
  expect(readKey(dir)).toBe(k);
});

// ---- an existing key file must be the human's own (Task 6 review, Minor 1) ----

const REFUSED = () => `${keyPath(dir)} is not a drover key; remove it and start the daemon again`;
const VALID = 'ab'.repeat(32);

/** Both readers refuse the file with the same message, which holds the path only. */
function expectRefused(): void {
  for (const read of [ensureKey, readKey]) {
    let error: Error | undefined;
    try {
      read(dir);
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).toBe(REFUSED());
    expect(error?.message).not.toContain(VALID);
  }
}

test('a key file that is a symlink is refused, even to a good key, and is not followed', () => {
  const other = mkdtempSync(join(tmpdir(), 'drover-key-'));
  try {
    writeFileSync(join(other, 'real.key'), VALID, { mode: 0o600 });
    symlinkSync(join(other, 'real.key'), keyPath(dir));
    expectRefused();
    expect(lstatSync(keyPath(dir)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(other, 'real.key'), 'utf8')).toBe(VALID);
    rmSync(keyPath(dir));
    symlinkSync(join(other, 'gone'), keyPath(dir)); // dangling: not created through, either
    expectRefused();
    expect(existsSync(join(other, 'gone'))).toBe(false);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test.each([0o644, 0o640, 0o604, 0o660, 0o601, 0o610])('a key file with mode %o is refused', mode => {
  writeFileSync(keyPath(dir), VALID);
  chmodSync(keyPath(dir), mode);
  expectRefused();
  chmodSync(keyPath(dir), 0o600);
  expect(ensureKey(dir)).toBe(VALID);
  expect(readKey(dir)).toBe(VALID);
});

test('a key file with fewer rights than 0600 for its owner is still the owner\'s own', () => {
  writeFileSync(keyPath(dir), VALID);
  chmodSync(keyPath(dir), 0o400);
  expect(readKey(dir)).toBe(VALID);
  expect(ensureKey(dir)).toBe(VALID);
});

test('a key file owned by another user is refused', () => {
  writeFileSync(keyPath(dir), VALID, { mode: 0o600 });
  const getuid = process.getuid!;
  process.getuid = () => getuid() + 1; // as another user's file looks to this process
  try {
    expectRefused();
  } finally {
    process.getuid = getuid;
  }
  expect(readKey(dir)).toBe(VALID);
});

test('a directory or a FIFO in the key file\'s place is refused without waiting', () => {
  mkdirSync(keyPath(dir), { mode: 0o700 });
  expectRefused();
  rmSync(keyPath(dir), { recursive: true });
  Bun.spawnSync(['mkfifo', '-m', '600', keyPath(dir)]);
  expect(statSync(keyPath(dir)).isFIFO()).toBe(true);
  const start = Date.now();
  expectRefused();
  expect(Date.now() - start).toBeLessThan(1000);
});

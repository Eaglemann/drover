import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
    writeFileSync(keyPath(dir), content);
    expect(() => ensureKey(dir)).toThrow(`${keyPath(dir)} is not a drover key; remove it and start the daemon again`);
    expect(readFileSync(keyPath(dir), 'utf8')).toBe(content); // never overwritten
  }
});

test('readKey returns the file as it is, or null when there is none', () => {
  expect(readKey(dir)).toBeNull();
  const k = ensureKey(dir);
  expect(readKey(dir)).toBe(k);
});

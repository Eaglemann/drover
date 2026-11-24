import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardScript, promptCap } from '../smoke/guard';

/*
 * The smoke suite's prompt cap, without the suite: the number the suite takes from `DROVER_SMOKE_MAX`, and the shell guard that stands
 * in front of herdr on the daemon's PATH. Here the guard stands in front of a stand-in script; no herdr and no agent is started.
 */
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test.each<[string | undefined, number]>([
  [undefined, 5], ['5', 5], ['3', 3], ['9', 5], ['0', 0], ['2.5', 0], ['-1', 0], ['abc', 0], ['', 0], ['1e1', 0], [' 2', 0], ['Infinity', 0],
])('DROVER_SMOKE_MAX=%p caps the run at %p prompts: anything but a positive integer lets none through', (value, cap) => {
  expect(promptCap(value)).toBe(cap);
});

function guard(cap: string, typed: string): { code: number; out: string; typed: string } {
  const dir = mkdtempSync(join(tmpdir(), 'drover-guard-'));
  dirs.push(dir);
  const wrapper = join(dir, 'stand-in');
  writeFileSync(wrapper, '#!/bin/sh\necho ran\n', { mode: 0o755 });
  writeFileSync(join(dir, 'herdr'), guardScript(dir, join(dir, 'prompts.log'), wrapper), { mode: 0o755 });
  writeFileSync(join(dir, 'cap'), cap);
  writeFileSync(join(dir, 'typed'), typed);
  const r = Bun.spawnSync([join(dir, 'herdr'), '--session', 'x', 'agent', 'prompt', 'pane-1', 'hello'], { stdout: 'pipe', stderr: 'pipe' });
  return { code: r.exitCode, out: r.stdout.toString().trim(), typed: readFileSync(join(dir, 'typed'), 'utf8').trim() };
}

test('the guard lets a prompt through only below an integer cap, and counts it', () => {
  expect(guard('2\n', '1\n')).toEqual({ code: 0, out: 'ran', typed: '2' });
  expect(guard('2\n', '2\n')).toMatchObject({ code: 1, out: '', typed: '2' });
  expect(guard('0\n', '0\n')).toMatchObject({ code: 1, out: '' });
});

test.each(['2.5\n', 'abc\n', '', '-1\n', '1e3\n', '5 5\n'])('the guard fails closed on the cap %p', cap => { // V-M1: `[ 3 -ge 2.5 ]` is an error, not "below the cap"
  expect(guard(cap, '0\n')).toMatchObject({ code: 1, out: '', typed: '0' });
});

test('the guard fails closed on a count it cannot read, and passes what is no prompt', () => {
  expect(guard('5\n', 'x\n')).toMatchObject({ code: 1, out: '' });
  const dir = mkdtempSync(join(tmpdir(), 'drover-guard-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'stand-in'), '#!/bin/sh\necho ran "$@"\n', { mode: 0o755 });
  writeFileSync(join(dir, 'herdr'), guardScript(dir, join(dir, 'prompts.log'), join(dir, 'stand-in')), { mode: 0o755 });
  expect(Bun.spawnSync([join(dir, 'herdr'), 'pane', 'list'], { stdout: 'pipe' }).stdout.toString().trim()).toBe('ran pane list'); // no cap file at all: not a prompt, not counted
});

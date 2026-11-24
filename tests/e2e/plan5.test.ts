import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realVault, TEST_VAULT } from '../../src/config/vault';
import { FAKE_CONTINUE } from '../../src/herdr/driver';
import type { Ask } from '../../src/types';
import { writeTempProject } from '../unit/helpers-config';
import { ENV, ROOT } from './isolate';
import { bin, clearSession, exited, git as plainGit, herdr, linterStandIn, noneLeft, type Server, SERVER_PATTERN, SESSION, skip, startServer, stopServer, timed, waitForPane } from './helpers';
import type { StandinPr } from './gh-standin';
import { until, VAULT_NOTES, type World, world } from './world';

// Plan 5 end to end on a real herdr server (session drover-test): the linter, decision records and reasons, the evidence file, Keeper
// and the vault, a stage's own panel, `drover drift` and onboarding. Every agent is the fake one, every remote a local bare repository,
// `gh` the stand-in, and every vault a temp one under its test's root (world.ts `makeVault`): the owner's real vault is never looked at.
// The brief's limit is 180 s a test; each test says its own bounds, which sum below its limit.
if (skip) console.log(`skipping the plan 5 e2e tests: ${skip}`);

const SCRIBE = '---\nagent: fake\ncan: [read_code, edit_docs, commit]\n---\nYou write the pull request text.\n';
const STANDARDS = '---\nagent: fake\ncan: [read_code]\n---\nYou hold the code to its documents.\n';
const FILES = { 'personas/scribe.md': SCRIBE };
const BUILD = { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' };
const PR = { id: 'pr', owner: 'scribe', prompt: 'prompts/pr.md', gate: 'human' };
const REMEMBER = { id: 'remember', owner: 'keeper', prompt: 'prompts/remember.md' };
const WATCH = { id: 'watch', on_reject: 'build' };
/** build, the pr gate, Keeper, the watch (and Keeper once more with the outcome). */
const KEPT = { stages: [BUILD, PR, REMEMBER, WATCH] };
const SPEC = { id: 'spec', owner: 'planner', prompt: 'prompts/spec.md', gate: 'human', panel: ['comprehension', 'readiness'], panel_prompt: 'prompts/spec-review.md' };
const write = (file: string, text: string) => ({ write: { file, text } });
const BUILDS = [write('WORKTREE:api/cart.txt', 'one\n'), 'pass'];
const TODAY = new Date().toISOString().slice(0, 10);

/** Every git command this file runs, as its arguments: its command log, which the file's end check reads for the real vault's path. */
const commands: string[] = [];
const git = (...args: string[]): string => {
  commands.push(args.join(' '));
  return plainGit(...args);
};

const stateOf = async (w: World, key: string) => (await w.json<{ key: string; state: string }[]>('ticket', 'list')).find(t => t.key === key)?.state;
const whenState = (w: World, key: string, state: string, ms: number) => until(`${key} to be ${state}`, async () => ((await stateOf(w, key)) === state ? true : undefined), ms);
const openPanes = (): string[] => (JSON.parse(herdr('pane', 'list')).result.panes as { pane_id: string }[]).map(p => p.pane_id);
const prsOf = (w: World, repo: string): StandinPr[] => Object.values(w.gh.state().prs).filter(p => p.repo === `acme/${repo}`);
const refs = (w: World): string => Object.values(w.bares).map(bare => git('--git-dir', bare, 'for-each-ref')).filter(Boolean).join('\n');
const inVault = (w: World, ...args: string[]): string => git('-C', w.vault, ...args);
/** `git status --porcelain` of the vault, as git printed it (not trimmed), with no config of the developer's. */
const porcelain = (w: World): string => {
  commands.push(`-C ${w.vault} status --porcelain`);
  return Bun.spawnSync(['git', '-C', w.vault, 'status', '--porcelain'], { timeout: 10_000, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).stdout.toString();
};
const logged = async (w: World, key: string, action: string): Promise<string[]> => (await w.logOf(key)).filter(l => l.action === action).map(l => l.reason ?? '');
const vaultAsks = async (w: World, key: string): Promise<Ask[]> => (await w.asksOf(key)).filter(a => a.kind === 'vault');
/**
 * Every pane id a seat of the ticket is seen with, from now until `stop`: `ticket show` names a seat's pane only while the seat has
 * one (the daemon clears it when it closed the pane, and also when it left a pane that is no longer the ticket's own), so a check
 * that no seat pane is left must hold the ids from while the seats worked. Polled over the socket; a daemon that is down is waited out.
 */
function seatPanes(w: World, key: string): { stop(): Promise<string[]> } {
  const seen = new Set<string>();
  let on = true;
  const end = Date.now() + 10 * 60_000; // a test that threw before `stop` leaves no poller behind for good
  const polling = (async () => {
    while (on && Date.now() < end) {
      try {
        for (const s of (await w.show(key)).seats) if (s.paneId) seen.add(s.paneId);
      } catch { /* no such ticket yet, or no daemon right now */ }
      await new Promise(r => setTimeout(r, 25));
    }
  })();
  return { stop: async () => { on = false; await polling; return [...seen]; } };
}

/** A folder with a `git` that writes down where it runs and its arguments, then runs the real one: put first on a daemon's PATH, it is that daemon's git command log. */
function loggedGit(): { dir: string; lines(): string[] } {
  const dir = mkdtempSync(join(ROOT, 'g-'));
  const log = join(dir, 'git.log');
  writeFileSync(join(dir, 'git.tmp'), `#!/bin/sh\n{ printf '%s\\t' "$PWD"; for a in "$@"; do printf '%s\\t' "$a"; done; printf '\\n'; } >> '${log}'\nexec '${Bun.which('git')}' "$@"\n`, { mode: 0o755 });
  renameSync(join(dir, 'git.tmp'), join(dir, 'git'));
  return { dir, lines: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}

const inbox = async (w: World) => (await w.json<{ asks: { ticket: string; kind: string; title: string; body: string }[] }>('inbox')).asks;

/** Commits `files` on `main` of the repo's main checkout, as its owner would before a ticket starts. */
function commit(w: World, repo: string, files: Record<string, string>): void {
  const main = w.mains[repo]!;
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(main, rel, '..'), { recursive: true });
    writeFileSync(join(main, rel), text);
  }
  git('-C', main, 'add', '-A', '-f');
  git('-C', main, 'commit', '-q', '-m', 'the owner\'s own');
}

/** Someone else's pull request `number` on api, open, as the stand-in answers `pr view` for it. */
function theirs(w: World, number: number, head: string): void {
  const url = `https://github.com/acme/api/pull/${number}`;
  w.gh.change(s => {
    s.prs[url] = {
      number, url, repo: 'acme/api', state: 'OPEN', isDraft: false, title: `Their change ${number}`, body: 'What it does.', headRefName: `their-${number}`, baseRefName: 'main', headRefOid: head,
      statusCheckRollup: [], comments: [], reviews: [], additions: 1, deletions: 0, files: [],
    };
  });
}

/** Every pull request of the stand-in is merged, and a daemon that starts polls at once (the minute is its own memory): the watch sees it now. */
async function merged(w: World): Promise<void> {
  w.gh.change(s => { for (const p of Object.values(s.prs)) p.state = 'MERGED'; });
  await w.stopDaemon();
  await w.startDaemon();
}

/** S-1 on the flow `KEPT` up to its pr gate, which is returned still open. */
async function toPrGate(w: World, steps: object, key = 'S-1', ms = 45_000): Promise<Ask> {
  await w.add(key, { build: BUILDS, ...steps });
  return w.whenAsked(key, 'pr ready', ms);
}

let server: Server | undefined;

describe.skipIf(Boolean(skip))('plan 5: rules, records, the vault, a stage panel and drift', () => {
  beforeAll(() => timed('plan5 beforeAll', async () => {
    clearSession();
    server = await startServer();
  }), 60_000);

  afterAll(() => timed('plan5 afterAll', async () => {
    try {
      await stopServer(server);
    } finally {
      herdr('session', 'delete', SESSION);
    }
    if (server) expect(exited(server)).toBe(true);
    await noneLeft(SERVER_PATTERN);
    await noneLeft('agents/fake.ts --run');
    await noneLeft('daemon/main.ts');
    await noneLeft('gh-standin.ts');
    await noneLeft('cli/main.ts board');
    // No git command of this file ever named the owner's real vault (its path as a string: nothing looks at it).
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter(c => c.includes(realVault()))).toEqual([]);
  }), 90_000);

  // Bounds: to the gate 60 s (two rounds and two linter runs), to done 30 s.
  test('the linter sends a build back once, then its pass is on the gate and in the evidence', async () => {
    const w = await world({ overrides: { stages: [{ ...BUILD, gate: 'human' }] } });
    await w.run(async () => {
      // The repo's own rule file and its linter program, both committed before the ticket: the daemon runs only a program that was in the
      // worktree before the ticket's first agent, and that the ticket did not change. It fails while `ok.txt` is missing where it runs.
      linterStandIn(w.mains.api!, '[ -f ok.txt ] && exit 0\necho \'a -> b not allowed\'\nexit 1');
      commit(w, 'api', { '.dependency-cruiser.cjs': 'module.exports = { forbidden: [] };\n' });
      await w.add('S-1', { build: ['pass', write('WORKTREE:api/ok.txt', 'ok\n'), 'pass'] });
      const gate = await w.whenAsked('S-1', 'build ready', 60_000);
      const actions = (await w.drover('log', 'S-1')).split('\n').map(l => l.split('  ')[2]).filter(a => a?.startsWith('rules.'));
      expect(actions).toEqual(['rules.fail', 'rules.pass']);
      expect(gate.body).toContain('Architecture rules: api: dependency-cruiser passed');
      const evidence = await w.cli('ticket', 'show', 'S-1', '--evidence');
      expect(evidence.code).toBe(0);
      expect(evidence.out).toContain('rules api: dependency-cruiser passed');
      await w.reply(gate.id, 'approve');
      await whenState(w, 'S-1', 'done', 30_000);
    });
  }, 150_000);

  // Bounds: the diff ask 45 s, the pr gate 60 s (two rounds of pr), to watching 30 s.
  test('an ask-first edit needs a reason, the reason is in scope.json, and the pr stage must write the record that quotes it', async () => {
    const w = await world({ overrides: { stages: [BUILD, PR, WATCH] }, files: FILES, remotes: true });
    await w.run(async () => {
      commit(w, 'api', { 'ARCHITECTURE.md': '# api\n' }); // the repo keeps decision records
      const record = `docs/decisions/${TODAY}-S-1.md`;
      await w.add('S-1', {
        build: [write('WORKTREE:api/package.json', '{ "dependencies": { "tax": "1.0.0" } }\n'), 'pass'],
        // The first record names the ticket and not the reason: sent back once. The second quotes it.
        pr: [write(`WORKTREE:api/${record}`, 'S-1: adds the tax library.\n'), 'pass', write(`WORKTREE:api/${record}`, 'S-1: adds the tax library. Reason: needed for the tax lib\n'), 'pass'],
      });
      const diff = await until('the diff ask of S-1', async () => (await w.asksOf('S-1')).find(a => a.kind === 'diff'), 45_000);
      expect(diff.body).toContain('package.json');
      const bare = await w.cli('answer', String(diff.id), 'approve');
      expect(bare.code).toBe(2);
      expect(bare.err).toContain('This approval needs your reason');
      await w.drover('answer', String(diff.id), 'approve', '--why', 'needed for the tax lib');
      expect(JSON.parse(readFileSync(join(w.state, 'tickets', 'S-1', 'scope.json'), 'utf8')).important).toMatchObject([{ repo: 'api', file: 'package.json', reason: 'needed for the tax lib' }]);

      const gate = await w.whenAsked('S-1', 'pr ready', 60_000);
      expect((await w.show('S-1')).runs.filter(r => r.stageId === 'pr').map(r => r.round)).toEqual([2]);
      expect(gate.body).toContain(`Decision records: api: ${record}`);
      expect(gate.body).toContain('your reason: needed for the tax lib');
      await w.reply(gate.id, 'approve');
      await w.waitForState('S-1', 'watching', 30_000);
      const { branch } = (await w.show('S-1')).worktrees.find(t => t.repo === 'api')!;
      expect(git('--git-dir', w.bares.api!, 'ls-tree', '-r', '--name-only', `refs/heads/${branch}`).split('\n')).toContain(record);
      const [pr] = prsOf(w, 'api');
      expect(pr!.headRefName).toBe(branch);
      expect(pr!.body).not.toContain('needed for the tax lib'); // the reason is in the record, which is in the diff; the pull request's text is the agent's own
      const evidence = readFileSync(join(w.state, 'tickets', 'S-1', 'evidence.md'), 'utf8');
      expect(evidence).toContain('reason: needed for the tax lib');
      expect(evidence).toContain('approved by the human at');
      await w.drover('ticket', 'cancel', 'S-1');
    });
  }, 170_000);

  // Case a (a fake Keeper end to end). Bounds: to the gate 45 s, to watching 30 s, the restart 20 s, to done 45 s.
  test('Keeper writes the vault after pr and again with the outcome; drover commits; nothing is pushed', async () => {
    // T12-M3: every git command of this world's daemon is written down, so "the real vault was never named" is a check that can fail.
    const daemonGit = loggedGit();
    const w = await world({ overrides: KEPT, files: FILES, remotes: true, vault: true, env: { PATH: `${daemonGit.dir}:${process.env.PATH}` } });
    await w.run(async () => {
      const panes = seatPanes(w, 'S-1');
      // Hooks `--no-verify` does not skip: none of them may run for a commit of drover's.
      const marker = join(w.root, 'hook-ran');
      for (const hook of ['post-commit', 'prepare-commit-msg', 'reference-transaction']) {
        writeFileSync(join(w.vault, '.git', 'hooks', hook), `#!/bin/sh\necho ${hook} >> '${marker}'\n`);
        chmodSync(join(w.vault, '.git', 'hooks', hook), 0o755);
      }
      const gate = await toPrGate(w, { '@seat': { keeper: [write('VAULT:notes/S-1.md', 'v1\n'), 'done', write('VAULT:notes/S-1.md', 'v2 merged\n'), 'done'] } });
      expect(inVault(w, 'rev-list', '--count', 'HEAD')).toBe('1'); // nothing before the gate
      await w.reply(gate.id, 'approve');
      await w.waitForState('S-1', 'watching', 30_000);
      expect(inVault(w, 'log', '-1', '--format=%an %s')).toBe('drover drover: S-1 notes (after pr)');
      expect(inVault(w, 'show', '--name-only', '--format=', 'HEAD')).toBe('notes/S-1.md'); // only the note
      expect(inVault(w, 'status', '--porcelain')).toBe('');
      expect(readFileSync(join(w.vault, 'notes/S-1.md'), 'utf8')).toBe('v1\n');

      await merged(w);
      await whenState(w, 'S-1', 'done', 45_000);
      expect(inVault(w, 'log', '--format=%an %s').split('\n')).toEqual(['drover drover: S-1 notes (outcome)', 'drover drover: S-1 notes (after pr)', 'test init']);
      expect(readFileSync(join(w.vault, 'notes/S-1.md'), 'utf8')).toBe('v2 merged\n');
      expect((await w.drover('log', 'S-1')).split('\n').filter(l => l.includes('  vault.write  '))).toHaveLength(2);
      expect(existsSync(marker)).toBe(false);
      const { seats, runs } = await w.show('S-1');
      expect(runs.filter(r => r.stageId === 'remember').map(r => r.state)).toEqual(['passed', 'passed']);
      expect(seats.map(s => [s.role, s.persona, s.outcome])).toEqual([['keeper', 'keeper', 'done'], ['keeper', 'keeper', 'done']]);
      // T12-I1: the panes the Keepers had while they worked (the store names none any more) are closed.
      const had = await panes.stop();
      expect(had.length).toBeGreaterThan(0);
      const open = openPanes();
      expect(had.filter(p => open.includes(p))).toEqual([]);
      expect(await inbox(w)).toEqual([]);
      // The daemon's own git: it worked in this world's vault, and no command of it named the owner's real vault, by either home.
      const ran = daemonGit.lines();
      expect(ran.filter(l => l.includes(`--git-dir=${w.vault}/.git`)).length).toBeGreaterThan(0);
      expect(ran.filter(l => l.includes(realVault()) || l.includes(join(ENV.HOME, 'Documents', 'vault')))).toEqual([]);
    });
  }, 170_000);

  // Bounds: to the gate 45 s, to watching 30 s, the ask 15 s, the board 30 s.
  test('a secret in a note is reverted and asked about, the ticket goes on, and approve restores it', async () => {
    const w = await world({ overrides: KEPT, files: FILES, remotes: true, vault: true });
    await w.run(async () => {
      const gate = await toPrGate(w, { '@seat': { keeper: [write('VAULT:notes/S-1.md', 'api_key = abcdefghijklmnop\n'), 'done'] } });
      await w.reply(gate.id, 'approve');
      await w.waitForState('S-1', 'watching', 30_000);
      const asks = await until('the vault ask of S-1', async () => { const all = await inbox(w); return all.length ? all : undefined; }, 15_000);
      expect(asks.map(a => [a.ticket, a.kind, a.title])).toEqual([['S-1', 'vault', 'S-1: a vault write was reverted']]);
      expect(asks[0]!.body).toContain('notes/S-1.md:1 assigned secret');
      expect(asks[0]!.body).not.toContain('abcdefgh');
      expect(await stateOf(w, 'S-1')).toBe('watching');
      expect(inVault(w, 'log', '-1', '--format=%s')).toStartWith('Revert');
      expect(existsSync(join(w.vault, 'notes/S-1.md'))).toBe(false);
      // The run failed: the board marks the ticket.
      const pane = await w.board();
      await waitForPane(pane, ['+ BOARD - shop', 'S-1 v!'], 30_000);
      const [ask] = await vaultAsks(w, 'S-1');
      await w.drover('answer', String(ask!.id), 'approve', '--why', 'a fixture, not a real password'); // (final fix wave, V-M10: a restore needs a reason)
      expect(readFileSync(join(w.vault, 'notes/S-1.md'), 'utf8')).toBe('api_key = abcdefghijklmnop\n');
      expect(await inbox(w)).toEqual([]);
      await w.drover('ticket', 'cancel', 'S-1');
    });
  }, 170_000);

  // Bounds: to the gate 45 s, to watching 30 s.
  test('a vault with its owner\'s uncommitted notes is written around, and nothing of theirs is committed', async () => {
    const w = await world({ overrides: KEPT, files: FILES, remotes: true, vault: true });
    await w.run(async () => {
      const gate = await toPrGate(w, { '@seat': { keeper: [write('VAULT:notes/S-1.md', 'a note\n'), write('VAULT:modified.md', 'KEEPER WAS HERE\n'), 'done'] } });
      // The owner, before Keeper: one note staged, one modified, one new.
      writeFileSync(join(w.vault, 'staged.md'), 'staged by its owner\n');
      inVault(w, 'add', 'staged.md');
      writeFileSync(join(w.vault, 'modified.md'), 'modified by its owner\n');
      writeFileSync(join(w.vault, 'mine.md'), 'mine\n');
      const status = porcelain(w);
      expect(status.split('\n').filter(Boolean).sort()).toEqual([' M modified.md', '?? mine.md', 'M  staged.md']);
      await w.reply(gate.id, 'approve');
      await w.waitForState('S-1', 'watching', 30_000);
      expect(inVault(w, 'show', '--name-only', '--format=', 'HEAD')).toBe('notes/S-1.md');
      expect(porcelain(w)).toBe(status); // byte for byte
      expect(readFileSync(join(w.vault, 'modified.md'), 'utf8')).toBe('modified by its owner\n');
      expect(inVault(w, 'show', 'HEAD:modified.md')).toBe(VAULT_NOTES['modified.md'].trim()); // as it was committed before
      expect(JSON.parse(readFileSync(join(w.state, 'tickets', 'S-1', 'vault', 'dirty.json'), 'utf8'))).toEqual(['mine.md', 'modified.md', 'staged.md']);
      expect(await inbox(w)).toEqual([]);
      await w.drover('ticket', 'cancel', 'S-1');
    });
  }, 120_000);

  // With case c (a failed remember run does not block: the ticket finishes and a vault ask exists).
  // Bounds: (c) the gate 30 s, done 20 s; (a) the gate 40 s, watching 20 s, the board 20 s; case c the restart 20 s, done 30 s; (b) the gate 40 s, watching 20 s:
  // 240 s of bounds for four runs in two worlds, each world's start (30 s) and close (15 s) besides: 330 s, so the limit is 360 s, not the brief's 180 s.
  test('a vault in the middle of a merge, a missing vault block and a dry run each skip Keeper and hold nothing', async () => {
    const w = await world({ overrides: KEPT, files: FILES, remotes: true, vault: true });
    await w.run(async () => {
      // Each ticket's Keeper is scripted to write a note: one that ran, where none may, would leave it in the vault.
      const keeper = (name: string) => ({ '@seat': { keeper: [write(`VAULT:notes/${name}.md`, 'written by a Keeper that should not have run\n'), 'done'] } });
      // (c) a dry run with the vault, while the vault is ready for a Keeper: it is skipped all the same, and no seat is made
      await w.add('S-3', { build: BUILDS, ...keeper('S-3') }, { dry: true });
      await w.reply((await w.whenAsked('S-3', 'pr ready', 30_000)).id, 'approve');
      await whenState(w, 'S-3', 'done', 20_000);
      expect(await logged(w, 'S-3', 'remember.skip')).toEqual(['a dry run writes nothing to the vault', 'a dry run writes nothing to the vault']); // after pr, and with the outcome
      expect((await w.show('S-3')).seats).toEqual([]);
      expect(inVault(w, 'rev-list', '--count', 'HEAD')).toBe('1');
      expect(porcelain(w)).toBe('');

      // (a) the owner is in the middle of a merge when Keeper would start
      const gate = await toPrGate(w, keeper('S-1'), 'S-1', 40_000);
      writeFileSync(join(w.vault, '.git', 'MERGE_HEAD'), `${inVault(w, 'rev-parse', 'HEAD')}\n`);
      await w.reply(gate.id, 'approve');
      await w.waitForState('S-1', 'watching', 20_000);
      expect(await logged(w, 'S-1', 'remember.fail')).toEqual([expect.stringContaining('the vault is in the middle of a merge')]);
      expect((await w.show('S-1')).seats.map(s => [s.role, s.outcome, s.paneId])).toEqual([['keeper', 'failed', null]]); // refused when it would start: no agent, no pane
      expect(await logged(w, 'S-1', 'seat.start')).toEqual([]);
      expect(existsSync(join(w.vault, 'notes/S-1.md'))).toBe(false);
      expect(await inbox(w)).toEqual([]);
      const pane = await w.board();
      await waitForPane(pane, ['+ BOARD - shop', 'S-1 v!'], 20_000);

      // Case c: the outcome run fails too (the merge is still there): the ticket is done all the same, and that is said in an ask beside it.
      await merged(w);
      await whenState(w, 'S-1', 'done', 30_000);
      expect((await w.show('S-1')).runs.filter(r => r.stageId === 'remember').map(r => r.state)).toEqual(['failed', 'failed']);
      const asks = await inbox(w);
      expect(asks.map(a => [a.ticket, a.kind, a.title])).toEqual([['S-1', 'vault', 'S-1: the vault was not written']]);
      expect(asks[0]!.body).toContain('the vault is in the middle of a merge');
      expect(await logged(w, 'S-1', 'seat.start')).toEqual([]);
      expect(existsSync(join(w.vault, 'notes/S-1.md'))).toBe(false);
      expect(inVault(w, 'rev-list', '--count', 'HEAD')).toBe('1');
    });

    // (b) a project with a remember stage and no vault block
    const none = await world({ overrides: KEPT, files: FILES, remotes: true });
    await none.run(async () => {
      const gate = await toPrGate(none, {}, 'S-2', 40_000);
      await none.reply(gate.id, 'approve');
      await none.waitForState('S-2', 'watching', 20_000);
      expect(await logged(none, 'S-2', 'remember.skip')).toEqual(['no vault is configured']);
      expect((await none.show('S-2')).seats).toEqual([]);
      await none.drover('ticket', 'cancel', 'S-2');
    });
  }, 360_000);

  // Bounds: the first rejection 45 s, the gate 60 s, to done 30 s.
  test('the spec is reviewed before its gate: a blocking finding on spec.md sends it back, and the gate comes only after a pass', async () => {
    // Every herdr command of this world's daemon goes through a wrapper that writes its arguments down first: what was typed into a pane is read there.
    const dir = mkdtempSync(join(ROOT, 'h-'));
    const typed = join(dir, 'herdr.log');
    writeFileSync(join(dir, 'herdr.tmp'), `#!/bin/sh\n{ for a in "$@"; do printf '%s\\t' "$a"; done; printf '\\n'; } >> '${typed}'\nexec '${bin}' "$@"\n`, { mode: 0o755 });
    renameSync(join(dir, 'herdr.tmp'), join(dir, 'herdr'));
    const w = await world({ overrides: { stages: [SPEC] }, env: { PATH: `${dir}:${process.env.PATH}` } });
    await w.run(async () => {
      const at = (severity: string, text: string) => ({ severity, repo: '@stage', file: 'spec.md', line: 1, text });
      const panes = seatPanes(w, 'S-1');
      await w.add('S-1', { '@seat': { readiness: [{ findings: [at('blocking', 'nothing can be checked')] }, { findings: [at('raise', 'say who owns the queue')] }] } });
      // After the first report the panel sends the spec back by itself: nothing is asked of the human.
      await until('the panel to send the spec back', async () => ((await w.actions('S-1')).includes('stage.reject') ? true : undefined), 45_000);
      expect(await inbox(w)).toEqual([]);
      const gate = await w.whenAsked('S-1', 'spec ready', 60_000);
      expect((await w.logOf('S-1')).filter(l => l.action === 'stage.reject').map(l => l.actor)).toEqual(['daemon']);
      expect((await w.show('S-1')).runs.map(r => [r.stageId, r.state])).toEqual([['spec', 'rejected'], ['spec', 'waiting_gate']]);
      expect(gate.body).toContain('readiness: @stage:spec.md:1 say who owns the queue');
      expect(existsSync(join(w.state, 'tickets', 'S-1', 'outputs', '02-spec', 'spec.md'))).toBe(true);
      await w.reply(gate.id, 'approve');
      await whenState(w, 'S-1', 'done', 30_000);
      // T12-I1: the panes the reviewers had while they worked (two at a time, in two rounds) are closed.
      const had = await panes.stop();
      expect(had.length).toBeGreaterThanOrEqual(2);
      const open = openPanes();
      expect(had.filter(p => open.includes(p))).toEqual([]);
      // What the daemon put into any pane: the fake agent's own command line to start it and, where a line was typed, its continue line.
      // No agent was prompted and no other text was sent. (Here every agent reported by itself: nothing needed a line.)
      const calls = readFileSync(typed, 'utf8').split('\n').filter(Boolean).map(l => l.split('\t').slice(2, -1)); // after `--session drover-test`
      const ran = calls.filter(c => c[0] === 'pane' && c[1] === 'run');
      expect(ran.length).toBe(6); // the planner twice, the two reviewers twice
      expect(ran.filter(c => !/agents\/fake\.ts' --run-dir '[^']+' --ctl '[^']+'$/.test(c.at(-1)!))).toEqual([]);
      expect(calls.filter(c => c[0] === 'agent')).toEqual([]);
      expect(calls.filter(c => c[0] === 'pane' && c[1] === 'send-text' && c.slice(3).join(' ') !== FAKE_CONTINUE)).toEqual([]);
    });
  }, 170_000);

  // Case e. Bounds: the seats 45 s, their panes 30 s, the kill and the restart 30 s, the gate 45 s, to done 30 s: 180 s of bounds; the world's
  // start (30 s) and close (15 s) besides: 225 s, so the limit is 240 s.
  test('a daemon killed while a stage panel is seated starts no second panel after its restart, and the gate has the kept proof', async () => {
    const w = await world({ overrides: { stages: [SPEC] } });
    await w.run(async () => {
      // Both reviewers do nothing until a line reaches them: the panel is certainly seated when the daemon dies.
      const panes = seatPanes(w, 'S-1');
      await w.add('S-1', { spec: [write('spec.md', 'one\ntwo\n'), 'pass'], '@seat': { comprehension: ['hang'], readiness: ['hang'] } });
      const seated = await until('both reviewers at work', async () => {
        const { seats } = await w.show('S-1');
        return seats.length === 2 && seats.every(s => s.state === 'working') ? seats : undefined;
      }, 45_000);
      for (const s of seated) await waitForPane(s.paneId!, ['drover fake agent: hanging'], 15_000, 'recent-unwrapped'); // a seat's pane is narrow
      const stale = await w.killDaemon(); // SIGKILL to the pid in this world's own lock file
      await w.startDaemon(stale);
      // No seat at work survives a daemon: each of the two ends `interrupted` and is seated once more, for the same report. The panel
      // itself is not started again: its record was kept before its seats were made. (The second seats report by themselves.)
      const gate = await w.whenAsked('S-1', 'spec ready', 45_000);
      const { runs, seats } = await w.show('S-1');
      expect(seats.map(s => [s.role, s.persona, s.try, s.round, s.outcome])).toEqual([
        ['reviewer', 'comprehension', 1, 1, 'interrupted'], ['reviewer', 'readiness', 1, 1, 'interrupted'], ['reviewer', 'comprehension', 2, 1, 'done'], ['reviewer', 'readiness', 2, 1, 'done'],
      ]);
      expect(seats.slice(0, 2).map(s => s.id)).toEqual(seated.map(s => s.id));
      expect(new Set(seats.map(s => s.runId)).size).toBe(1);
      expect(await logged(w, 'S-1', 'panel.verdict')).toEqual(['0 blocking, 0 to raise, 0 nits']); // one panel, one verdict
      // T12-I1: by the ids taken while the seats worked, those from before the kill among them: the store names no pane any more, closed or left.
      const had = await panes.stop();
      expect(had).toEqual(expect.arrayContaining(seated.map(s => s.paneId!)));
      const open = openPanes();
      expect(had.filter(p => open.includes(p))).toEqual([]); // the panes of the first two are closed too
      expect(runs.map(r => [r.stageId, r.state, r.proof])).toEqual([['spec', 'waiting_gate', 'judged']]);
      expect(readFileSync(join(w.state, 'tickets', 'S-1', 'outputs', '01-spec', 'spec.md'), 'utf8')).toBe('one\ntwo\n');
      expect(gate.body).toContain(join(w.state, 'tickets', 'S-1', 'outputs', '01-spec', 'spec.md'));
      await w.reply(gate.id, 'approve');
      await whenState(w, 'S-1', 'done', 30_000);
    });
  }, 240_000);

  // Case b (a review ticket's remember run). Bounds: the script 30 s, the brief 60 s, to done 45 s, the worktree 30 s: 165 s; the world's start
  // (30 s) and close (15 s) besides: 210 s, so the limit is 220 s.
  test('a review writes its brief to the vault once the human has read it', async () => {
    const w = await world({ overrides: { review: { owners: ['skeptic'], brief: 'planner', remember: 'keeper' } }, remotes: true, vault: true });
    await w.run(async () => {
      const head = git('--git-dir', w.bares.api!, 'rev-parse', 'refs/pull/1/head');
      theirs(w, 1, head);
      const before = refs(w);
      const scripted = w.scriptOnceMade('api-pr-1', { '@seat': { keeper: [write('VAULT:notes/api-pr-1.md', 'what the review found\n'), 'done'] } });
      await w.drover('review', 'https://github.com/acme/api/pull/1');
      await scripted;
      const brief = await w.whenAsked('api-pr-1', 'Review brief: api#1', 60_000);
      const [wt] = (await w.show('api-pr-1')).worktrees;
      expect(inVault(w, 'rev-list', '--count', 'HEAD')).toBe('1'); // nothing before the human read it
      await w.reply(brief.id, 'pass');
      await whenState(w, 'api-pr-1', 'done', 45_000);
      expect(inVault(w, 'log', '-1', '--format=%an %s')).toBe('drover drover: api-pr-1 notes (review)');
      expect(inVault(w, 'show', '--name-only', '--format=', 'HEAD')).toBe('notes/api-pr-1.md');
      expect((await w.show('api-pr-1')).runs.map(r => [r.stageId, r.state]).at(-1)).toEqual(['remember', 'passed']);
      await until('its worktree to be removed', async () => ((await w.show('api-pr-1')).worktrees.length === 0 && !existsSync(wt!.path) ? true : undefined), 30_000);
      expect(refs(w)).toBe(before);
      expect(Object.keys(w.gh.state().prs)).toEqual(['https://github.com/acme/api/pull/1']);
      expect(w.gh.calls().map(c => c.slice(0, 2).join(' '))).toEqual(['pr view']);
      expect(await inbox(w)).toEqual([]);
    });
  }, 220_000);

  // Case d (a drift ticket end to end). Bounds: the script 30 s, the report 60 s, to done 30 s, the worktree 30 s, the second report 60 s: 210 s;
  // the world's start (30 s) and close (15 s) besides: 255 s, so the limit is 270 s.
  test('drover drift --dry ends in a report in the inbox and changes nothing', async () => {
    const w = await world({ files: { 'personas/standards.md': STANDARDS }, remotes: true });
    await w.run(async () => {
      commit(w, 'api', { 'ARCHITECTURE.md': '# api\n' });
      const before = refs(w);
      const REPORT = '## api: ARCHITECTURE.md\n- the document names a layer `core`; the code has none (api:README.md:1)\n\n## api: docs/decisions\nNo drift detected\n';
      const scripted = w.scriptOnceMade('DRIFT-1', { drift: [write('drift.md', REPORT), 'pass'] });
      expect(await w.drover('drift', 'shop', '--dry')).toBe('DRIFT-1 started: api\n');
      await scripted;
      const task = await w.whenAsked('DRIFT-1', 'Drift report: shop', 60_000);
      expect(task.type).toBe('task');
      expect(task.body).toBe(REPORT.trimEnd());
      expect(task.body).toContain('No drift detected');
      expect(readFileSync(join(w.state, 'tickets', 'DRIFT-1', 'drift.md'), 'utf8')).toBe(REPORT);
      const [wt] = (await w.show('DRIFT-1')).worktrees;
      expect([wt!.repo, wt!.branch]).toEqual(['api', 'drover/drift/DRIFT-1']);
      await w.reply(task.id, 'pass');
      await whenState(w, 'DRIFT-1', 'done', 30_000);
      await until('its worktree to be removed', async () => ((await w.show('DRIFT-1')).worktrees.length === 0 && !existsSync(wt!.path) ? true : undefined), 30_000);
      expect((await w.show('DRIFT-1')).runs.map(r => [r.stageId, r.state])).toEqual([['drift', 'passed'], ['read', 'passed']]);
      for (const main of Object.values(w.mains)) expect(herdr('worktree', 'list', '--cwd', main)).not.toContain('drover/drift');
      expect(git('-C', w.mains.api!, 'worktree', 'list', '--porcelain')).not.toContain('drover/drift');
      // Observed: the branch stays in the repo when the worktree goes, at the main checkout's head, as the README says.
      expect(git('-C', w.mains.api!, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/drover/')).toBe(`refs/heads/drover/drift/DRIFT-1 ${git('-C', w.mains.api!, 'rev-parse', 'HEAD')}`);
      expect(refs(w)).toBe(before); // nothing was pushed
      expect(git('-C', w.mains.api!, 'status', '--porcelain')).toBe('');
      expect(w.gh.calls()).toEqual([]);
      const none = await w.cli('drift', 'shop', '--repo', 'web');
      expect(none.code).toBe(1);
      expect(none.err).toContain('nothing to compare');
      // T12-M2: once more with no script: the dry reader's own report, end to end, as the README has it ("a report that says nothing differs").
      expect(await w.drover('drift', 'shop', '--dry')).toBe('DRIFT-2 started: api\n');
      const plain = await w.whenAsked('DRIFT-2', 'Drift report: shop', 60_000);
      expect(plain.body).toBe('## api: ARCHITECTURE.md\nNo drift detected');
      await w.drover('ticket', 'cancel', 'DRIFT-2');
      expect(refs(w)).toBe(before);
      expect(w.gh.calls()).toEqual([]);
    });
  }, 270_000);

  // Bounds: none but the command line's own (60 s a command).
  test('project add offers onboarding and project onboard adds the ticket', async () => {
    const w = await world({ vault: true });
    await w.run(async () => {
      expect(await w.drover('project', 'add', w.project)).toContain('drover project onboard shop --repo web');
      await w.drover('project', 'onboard', 'shop', '--repo', 'web');
      expect((await w.json<{ key: string; state: string }[]>('ticket', 'list')).map(t => [t.key, t.state])).toEqual([['ONBOARD-web', 'new']]);

      // Once for the file: a project whose vault is the real vault as this world's daemon knows it (the account's home is the suite's own
      // there, so the folder is a temp one that does not exist) is refused by its spelling alone. The owner's own vault is not named here at all.
      const other = join(w.root, 'other');
      renameSync(writeTempProject({ name: 'other', vault: { path: join(ENV.HOME, 'Documents', 'vault') } }), other);
      const refused = await w.cli('project', 'add', other);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain(TEST_VAULT);
      expect(existsSync(join(ENV.HOME, 'Documents'))).toBe(false);
    });
  }, 120_000);
});

import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seatHandlers } from '../../src/daemon/seats';
import type { CheckRunner } from '../../src/engine/check';
import { Engine } from '../../src/engine/engine';
import { evidenceText } from '../../src/engine/evidence';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';
import { seatDir, ticketDir } from '../../src/paths';
import { answer, checks, openAsk, type ScriptedChecks, setup, teardown, writePrText } from './helpers';

/*
 * A store of plan 4 (schema 4) with tickets in flight, opened by this daemon: the final review's table, row by row. The tickets are
 * brought to their states by the engine itself; the store is then written to a file as plan 4 had it (no `asks.why`, snapshots
 * without `drift`, no `rules/` folder and no evidence file in a ticket), and a new engine starts on it, as after an update.
 * Rows of the table that are tested elsewhere: a flow with a stage named `remember` (remember.test.ts, E9), an old client (daemon.test.ts,
 * the protocol number). Not built here: a `limited` run (it needs a real agent kind's banner) and a `pr` run with a decision record.
 */
const scratch: string[] = [];
afterEach(() => {
  teardown();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

const STAGES = [
  { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { api: 'true' }, gate: 'human' },
  { id: 'review', owners: ['skeptic'], on_reject: 'build' },
  { id: 'pr', owner: 'planner', prompt: 'prompts/pr.md', gate: 'human' },
  { id: 'watch', on_reject: 'build' },
];
const NOT_LOOKED = 'Architecture rules: api: dependency-cruiser not run: the linter programs were not looked at when this ticket started';
const columns = (db: Database): Record<string, string[]> => Object.fromEntries((db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[])
  .map(t => [t.name, (db.query(`PRAGMA table_info(${t.name})`).all() as { name: string; type: string }[]).map(c => `${c.name} ${c.type}`).sort()]));

test('a plan 4 store with tickets in flight is taken over: each ticket ends where plan 4 would have left it, with the new rules where they apply', async () => {
  const base = checks();
  const held = { cwd: '' };
  const runCheck: ScriptedChecks = Object.assign(((command, cwd, ms, pgid) => (cwd === held.cwd && command === 'true' ? (base.calls.push({ command, cwd }), { result: new Promise(() => {}), kill() {} }) : base(command, cwd, ms, pgid))) as CheckRunner, { calls: base.calls });
  const env = await setup({ repos: { api: 'repos/api' }, stages: STAGES, limits: { max_active_tickets: 10, max_agents: 10 } }, runCheck);
  const { repo: first, engine: old } = env;
  env.git.holds = async (co, _tree, paths) => paths.filter(p => Bun.file(join(co.path, p)).size > 0);
  const start = async (key: string) => {
    await old.addTicket({ project: 'shop', key, title: `Ticket ${key}`, body: 'Body' });
    await old.startTicket(key);
    await old.idle();
    for (const main of Object.values(first.getTicket(key)!.config!.repos)) env.pr.remotes[main] = 'https://github.com/acme/api.git';
  };
  const live = (key: string) => first.liveRuns().find(r => r.ticket === key)!;
  const built = async (key: string) => {
    await old.agentDone({ runId: live(key).id }, { status: 'pass', summary: 'built' });
    await old.idle();
  };
  const wt = (key: string): string => first.worktreesFor(key)[0]!.path;

  await start('W-1'); // its agent at work
  await start('G-1'); // at its gate
  await built('G-1');
  for (const key of ['D-1', 'D-2']) { // an important change, asked about: open, and answered but not carried out
    await start(key);
    env.git.edit(wt(key), [{ path: 'package.json', status: 'M', sha: `p-${key}` }]);
    await built(key);
    expect(openAsk(first, key)).toMatchObject({ kind: 'diff' });
  }
  first.answerAsk(openAsk(first, 'D-2').id, 'approve', null, null); // plan 4 kept no reason; the daemon died before it carried the answer out
  await start('P-1'); // its review panel seated
  await built('P-1');
  await answer(old, first, 'P-1', 'approve');
  await start('F-1'); // watching its pull request
  await built('F-1');
  await answer(old, first, 'F-1', 'approve');
  const reviewer = first.seatsForTicket('F-1').find(s => s.state === 'working')!;
  writeFileSync(join(seatDir('F-1', reviewer.id), 'findings.skeptic.json'), '[]');
  await seatHandlers(old, first).done!(reviewer, { summary: 'reviewed' });
  await old.idle();
  writePrText(live('F-1'));
  await built('F-1');
  await answer(old, first, 'F-1', 'approve');
  await start('C-1'); // its check running: with a rule file and a linter program in its worktree
  writeFileSync(join(wt('C-1'), '.dependency-cruiser.cjs'), 'module.exports = {};\n');
  mkdirSync(join(wt('C-1'), 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(wt('C-1'), 'node_modules/.bin/depcruise'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(wt('C-1'), 'node_modules/.bin/depcruise'), 0o755);
  held.cwd = wt('C-1');
  void old.agentDone({ runId: live('C-1').id }, { status: 'pass', summary: 'built' }).catch(() => {});
  for (let i = 0; i < 400 && live('C-1').state !== 'checking'; i++) await new Promise(r => setTimeout(r, 5));

  const before = Object.fromEntries(first.listTickets().map(t => [t.key, [t.state, t.stageId, first.runsFor(t.key).at(-1)!.state]]));
  expect(before).toEqual({
    'W-1': ['active', 'build', 'working'], 'G-1': ['waiting_human', 'build', 'waiting_gate'], 'D-1': ['waiting_human', 'build', 'checking'], 'D-2': ['waiting_human', 'build', 'checking'],
    'P-1': ['active', 'review', 'working'], 'F-1': ['watching', 'watch', 'working'], 'C-1': ['active', 'build', 'checking'],
  });

  // ---- the store as plan 4 wrote it
  const dir = mkdtempSync(join(tmpdir(), 'drover-v4-'));
  scratch.push(dir);
  const file = join(dir, 'drover.db');
  writeFileSync(file, (first as unknown as { db: Database }).db.serialize());
  const v4 = new Database(file);
  v4.run('ALTER TABLE asks DROP COLUMN why');
  v4.run('ALTER TABLE asks DROP COLUMN audience'); // schema 7's
  v4.run('DROP TABLE rules'); // schema 6's
  for (const row of v4.query('SELECT key, config_json FROM tickets').all() as { key: string; config_json: string }[]) {
    const { drift: _drift, vault: _vault, ...config } = JSON.parse(row.config_json);
    v4.run('UPDATE tickets SET config_json = ? WHERE key = ?', [JSON.stringify(config), row.key]);
    rmSync(join(ticketDir(row.key), 'rules'), { recursive: true, force: true });
    rmSync(join(ticketDir(row.key), 'evidence.md'), { force: true });
  }
  v4.run('PRAGMA user_version = 4');
  const fixture = new Database(':memory:');
  fixture.exec(readFileSync('tests/fixtures/schema-v4.sql', 'utf8'));
  expect(columns(v4)).toEqual(columns(fixture)); // it is plan 4's schema, table by table
  v4.close();

  // ---- this daemon starts on it
  held.cwd = '';
  const repo = new Repo(openDb(file));
  const engine = new Engine({ repo, herdr: env.herdr, clock: env.clock, runCheck, fakeAgentCommand: d => `fake --run-dir ${d}`, pr: env.pr, git: env.git });
  await engine.reconcile();
  for (let i = 0; i < 5; i++) { // a check that was running is run again at the next look
    env.clock.t += 1000;
    await engine.tick();
    await engine.idle();
  }
  const ticket = (key: string) => repo.getTicket(key)!;
  const run = (key: string) => repo.runsFor(key).at(-1)!;

  // any snapshot: linters on, no stage panel, no Keeper
  for (const t of repo.listTickets()) {
    expect(t.config!.drift).toEqual({ linters: true });
    expect(t.config!.vault).toBeUndefined();
    expect(t.config!.stages.filter(s => s.panel !== undefined || s.keeper !== undefined)).toEqual([]);
  }
  // a working run, a run at its gate and a watching ticket: as they were
  expect([ticket('W-1').state, run('W-1').state]).toEqual(['active', 'working']);
  expect([ticket('F-1').state, ticket('F-1').stageId, run('F-1').stageId]).toEqual(['watching', 'watch', 'watch']);
  expect(openAsk(repo, 'G-1')).toMatchObject({ kind: 'gate', title: 'build ready', why: null });
  await engine.answerAsk(openAsk(repo, 'G-1').id, { answer: 'approve' }); // a gate takes no reason
  await engine.idle();
  expect([ticket('G-1').stageId, run('G-1').stageId]).toEqual(['review', 'review']);
  // an open diff ask: answerable, and approving it now needs a reason
  const diff = openAsk(repo, 'D-1');
  expect(diff).toMatchObject({ kind: 'diff', why: null });
  await expect(engine.answerAsk(diff.id, { answer: 'approve' })).rejects.toMatchObject({ code: 'why_required' });
  await engine.answerAsk(diff.id, { answer: 'approve', why: 'a patch bump' });
  await engine.idle();
  expect(openAsk(repo, 'D-1')).toMatchObject({ kind: 'gate', title: 'build ready' });
  // one answered approve and not carried out: carried out by the start, with no reason; the evidence says so
  expect(repo.asksForTicket('D-2').find(a => a.kind === 'diff')).toMatchObject({ state: 'answered', answer: 'approve', why: null, appliedAt: expect.any(Number) });
  expect(openAsk(repo, 'D-2')).toMatchObject({ kind: 'gate', title: 'build ready' });
  expect(evidenceText(repo, ticket('D-2'), 5000)).toMatch(/#\d+ diff "[^"\n]*": approved by the human at [^\n]*\nreason: no reason recorded\n/);
  // a run that was checking: checked again, at its gate; its linter is not run and the gate says why
  expect(runCheck.calls.filter(c => /depcruise/.test(c.command))).toEqual([]);
  expect(openAsk(repo, 'C-1')).toMatchObject({ kind: 'gate', title: 'build ready' });
  expect(openAsk(repo, 'C-1').body).toContain(NOT_LOOKED);
  // a panel run with a seat at work: the seat is seated again, and its verdict passes the run the plan 4 way (the stage has no panel of its own)
  const seats = repo.seatsForTicket('P-1');
  expect(seats.map(s => [s.role, s.try, s.outcome])).toEqual([['reviewer', 1, 'interrupted'], ['reviewer', 2, null]]);
  expect(seats[1]!.state).toBe('working');
  writeFileSync(join(seatDir('P-1', seats[1]!.id), 'findings.skeptic.json'), '[]');
  await seatHandlers(engine, repo).done!(seats[1]!, { summary: 'reviewed' });
  await engine.idle();
  expect(repo.runsFor('P-1').map(r => [r.stageId, r.state, r.proof])).toEqual([['build', 'passed', 'verified'], ['review', 'passed', 'judged'], ['pr', 'working', null]]);
  expect(repo.listTickets().filter(t => t.state === 'failed')).toEqual([]);
});

import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Engine } from '../../src/engine/engine';
import type { MockHerdr } from '../../src/herdr/mock';
import { FakePr } from '../../src/pr/fake';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, fakeGit, liveRun, openAsk, setup, started, teardown } from './helpers';

afterEach(teardown);

interface Env { engine: Engine; herdr: MockHerdr; repo: Repo; clock: { now(): number } }

/** A new engine on the same store and herdr, as a restarted daemon has, reconciled. */
async function restarted(env: Env): Promise<Engine> {
  await env.engine.idle();
  const engine = new Engine({ repo: env.repo, herdr: env.herdr, clock: env.clock, runCheck: checks(), fakeAgentCommand: dir => `fake --run-dir ${dir}`, pr: new FakePr(), git: fakeGit(env.repo) });
  await engine.reconcile();
  await engine.idle();
  return engine;
}

const emptyLog = (repo: Repo) => (repo as unknown as { db: { run(sql: string): void } }).db.run('DELETE FROM log');

test('no engine file reads the log to decide', () => {
  const files = [...new Bun.Glob('*.ts').scanSync('src/engine')];
  expect(files).toContain('engine.ts');
  // evidence.ts reads it to show it (plan 5, P15: check results, applied verdicts, dropped findings): once, and no engine file takes anything
  // from that module but the function that writes the file.
  for (const f of files.filter(f => f !== 'evidence.ts')) {
    const text = readFileSync(`src/engine/${f}`, 'utf8');
    expect(text).not.toMatch(/logFor\(|lastLogId\(|\bFROM\s+log\b/i);
    for (const m of text.matchAll(/import \{([^}]*)\} from '\.\/evidence'/g)) expect(m[1]!.trim()).toBe('writeEvidence');
  }
  const evidence = readFileSync('src/engine/evidence.ts', 'utf8');
  expect(evidence.match(/logFor\(|lastLogId\(|\bFROM\s+log\b/gi)).toEqual(['logFor(', 'logFor(']); // the stage runs' lines, and the vault's (plan 5, Task 9)
  expect(evidence).not.toMatch(/\b(runTo|ticketTo|seatTo|insertAsk|updateRun|updateTicket|answerAsk|markAsk|atomically)\(/); // it changes nothing in the store
});

test('a decision survives an emptied log', async () => {
  const env = await atStage('S-1', 'spec');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  const gate = openAsk(env.repo, 'S-1');
  expect(gate.kind).toBe('gate');
  env.repo.answerAsk(gate.id, 'approve', null); // the daemon died before carrying it out
  emptyLog(env.repo);
  await restarted(env);
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'active', stageId: 'build' });
  expect(env.repo.getAsk(gate.id)!.appliedAt).not.toBeNull();
  expect(env.repo.runsFor('S-1').map(r => `${r.stageId} ${r.state}`)).toEqual(['intake passed', 'spec passed', 'build working']);
  expect(env.repo.openAsks()).toEqual([]);
});

test('terminal id is stored on the run', async () => {
  const { engine, repo } = await started('S-1');
  await engine.tick();
  await engine.idle();
  expect(repo.liveRuns()[0]!.terminalId).toMatch(/^term_/);
});

test('herdr restarted while the daemon was down: the run is interrupted, not failed', async () => {
  const env = await started('S-1');
  await env.engine.tick();
  await env.engine.idle();
  const run = liveRun(env.repo);
  expect(run.terminalId).not.toBeNull();
  env.herdr.restart();
  await restarted(env);
  expect(env.repo.getRun(run.id)!.state).toBe('interrupted');
  expect(liveRun(env.repo)).toMatchObject({ stageId: run.stageId, n: run.n + 1, state: 'working' });
  expect(env.repo.getTicket('S-1')!.state).toBe('active');
});

test('queue order follows queuedSeq', async () => {
  const env = await setup();
  for (let i = 1; i <= 7; i++) {
    await env.engine.addTicket({ project: 'shop', key: `S-${i}`, title: `Ticket S-${i}`, body: 'Body' });
    await env.engine.startTicket(`S-${i}`);
  }
  const { repo } = env;
  expect(['S-6', 'S-7'].map(k => repo.getTicket(k)!.state)).toEqual(['queued', 'queued']);
  expect(repo.getTicket('S-6')!.queuedSeq!).toBeLessThan(repo.getTicket('S-7')!.queuedSeq!);
  repo.queueTicket('S-6'); // S-6 goes to the back of the line, behind S-7: only the store says so
  emptyLog(repo);
  // Two slots free at once: the scheduler, at the end of the next operation, takes both in queue order.
  repo.setTicketState('S-1', 'waiting_human');
  repo.setTicketState('S-2', 'waiting_human');
  await env.engine.tick();
  await env.engine.idle();
  const first = (key: string) => repo.runsFor(key)[0]!.id;
  expect(first('S-7')).toBeLessThan(first('S-6'));
});

test('a stop asked again keeps its cause and is counted once', async () => {
  const env = await atStage('S-1', 'build');
  const run = liveRun(env.repo);
  env.repo.setTicketState('S-1', 'waiting_human');
  env.repo.updateRun(run.id, { stops: 1, stopCause: 'timed out' }); // the daemon died before storing its ask
  let engine = await restarted(env);
  expect(openAsk(env.repo, 'S-1')).toMatchObject({ runId: run.id, kind: 'stopped_stage', title: 'build stopped: timed out' });
  expect(env.repo.getRun(run.id)).toMatchObject({ stops: 1, stopCause: 'timed out' });
  await answer(engine, env.repo, 'S-1', 'more rounds');
  engine = await restarted({ ...env, engine });
  expect(env.repo.openAsks()).toEqual([]);
  expect(env.repo.asksFor(run.id).filter(a => a.kind === 'stopped_stage')).toHaveLength(1);
  expect(env.repo.getRun(run.id)).toMatchObject({ stops: 1, state: 'working' });
});

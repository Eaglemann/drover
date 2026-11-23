import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterCommit } from '../../src/engine/after';
import { runCheck as realRunCheck } from '../../src/engine/check';
import type { Core } from '../../src/engine/core';
import { startOwnerless } from '../../src/engine/ownerless';
import { SCRIPT_OPTIONS, scriptStep } from '../../src/engine/scripts';
import { ticketDir } from '../../src/paths';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, liveRun, openAsk, type ScriptedChecks, setup, started, teardown, withScriptStage } from './helpers';

// Script stages on MockHerdr: the fixture's flow replaced by build (a fake agent, no check) and what the test names after it.

afterEach(teardown);

const pass = { status: 'pass', summary: 'ok' } as const;
const runOf = (repo: Repo, stageId: string, key = 'S-1') => repo.runsFor(key).find(r => r.stageId === stageId)!;
/** The calls that ran a script: the daemon's copy lies in the ticket's `scripts` folder. */
const scriptCalls = (runCheck: ScriptedChecks) => runCheck.calls.filter(c => c.command.includes(`${join('tickets', 'S-1', 'scripts')}/`));
const copyOf = (key: string, n: number, stageId: string): string => join(ticketDir(key), 'scripts', `${String(n).padStart(2, '0')}-${stageId}.ts`);
/** A flow whose build stage (a persona that commits) has a script itself, then review. */
const SCRIPTED_BUILD = {
  repos: { api: 'repos/api' },
  stages: [
    { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', script: 'scripts/ok.ts' },
    { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', on_reject: 'build' },
  ],
};

test('a script-only stage runs the snapshot copy with the context file and passes as verified', async () => {
  const runCheck = checks(['ok']);
  const { repo } = await atStage('S-1', 'notify', runCheck, withScriptStage());
  const call = runCheck.calls.at(-1)!;
  expect(call.command).toMatch(/ --no-env-file --config=\/dev\/null --no-install '.*\/tickets\/S-1\/scripts\/\d\d-notify\.ts' '.*\.context\.json'$/);
  expect(call.cwd).toBe(repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path);
  const contextFile = /'([^']*\.context\.json)'$/.exec(call.command)![1]!;
  expect(JSON.parse(readFileSync(contextFile, 'utf8'))).toMatchObject({
    ticket: { key: 'S-1', title: 'Ticket S-1', kind: 'ticket' }, stage: 'notify', ticketDir: ticketDir('S-1'), worktrees: [{ repo: 'api' }, { repo: 'web' }], prs: [],
  });
  expect(runOf(repo, 'notify')).toMatchObject({ state: 'passed', proof: 'verified', persona: null, paneId: null, summary: 'script scripts/ok.ts succeeded' });
  expect(repo.getTicket('S-1')!.state).toBe('done');
  expect(repo.logFor('S-1').filter(e => e.action.startsWith('script.')).map(e => `${e.actor} ${e.action}`)).toEqual(['daemon script.start', 'daemon script.pass']);
  expect(readFileSync(copyOf('S-1', 2, 'notify').replace(/\.ts$/, '.state'), 'utf8')).toBe('ok');
});

test('the copy is the text taken at ticket start, not the project file edited since', async () => {
  const runCheck = checks();
  const { engine, repo, projectRoot } = await started('S-1', withScriptStage(), runCheck);
  writeFileSync(join(projectRoot, 'scripts', 'ok.ts'), 'process.exit(1)');
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  await engine.idle();
  expect(runOf(repo, 'notify').state).toBe('passed');
  expect(readFileSync(copyOf('S-1', 2, 'notify'), 'utf8')).toBe('process.exit(0)\n'); // the fixture's text at start
  expect(runCheck.calls.at(-1)!.command).toContain(copyOf('S-1', 2, 'notify'));
  expect(runCheck.calls.at(-1)!.command).not.toContain(projectRoot);
});

test('a script-only stage holds no agent slot and is never parked for one', async () => {
  const stages = [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }, { id: 'notify', script: 'scripts/ok.ts' }, { id: 'notify2', script: 'scripts/ok.ts' }];
  const { engine, repo } = await started('S-1', { stages, limits: { max_agents: 1, max_active_tickets: 2 } });
  await engine.addTicket({ project: 'shop', key: 'S-2', title: 'Second', body: 'Body' });
  await engine.startTicket('S-2');
  expect(repo.getTicket('S-2')!.state).toBe('queued'); // the one agent slot is S-1's
  // S-1's build passes: its agent slot goes to S-2 while S-1 is in notify, and notify2 then starts with no agent slot free.
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  await engine.idle();
  expect(repo.getTicket('S-1')!.state).not.toBe('queued');
  expect(runOf(repo, 'notify').state).toBe('passed');
  expect(runOf(repo, 'notify2').state).toBe('passed');
  expect(repo.getTicket('S-1')!.state).toBe('done');
  expect(repo.liveRuns().filter(r => r.persona !== null).map(r => r.ticket)).toEqual(['S-2']);
  expect(repo.logFor('S-1').filter(e => e.action === 'ticket.queue')).toHaveLength(1); // at its start only
});

test('a failing script raises one choice ask and runs again on "run again"', async () => {
  const runCheck = checks(['fail:boom', 'ok']);
  const { engine, repo } = await atStage('S-1', 'notify', runCheck, withScriptStage());
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(repo.openAsks()).toHaveLength(1);
  const ask = openAsk(repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'script', type: 'choice', options: ['run again', 'cancel'], title: 'notify: script failed', runId: runOf(repo, 'notify').id });
  expect(ask.options).toEqual([...SCRIPT_OPTIONS]);
  expect(ask.body.startsWith('failed')).toBe(true);
  const file = /(\/\S+\.txt)$/.exec(ask.body)![1]!;
  expect(file.startsWith(join(ticketDir('S-1'), 'notes'))).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe('boom');
  expect(ask.body).not.toContain('boom'); // the output reaches the human as a file, not in the ask
  expect(runOf(repo, 'notify').state).toBe('checking');
  await answer(engine, repo, 'S-1', 'run again');
  expect(scriptCalls(runCheck)).toHaveLength(2);
  expect(repo.runsFor('S-1').filter(r => r.stageId === 'notify')).toHaveLength(1);
  expect(runOf(repo, 'notify')).toMatchObject({ state: 'passed', proof: 'verified' });
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(repo.openAsks()).toEqual([]);
});

test('a failing script\'s "cancel" cancels the ticket', async () => {
  const runCheck = checks(['fail:boom']);
  const { engine, repo } = await atStage('S-1', 'notify', runCheck, withScriptStage());
  await answer(engine, repo, 'S-1', 'cancel');
  expect(repo.getTicket('S-1')!.state).toBe('cancelled');
  expect(runOf(repo, 'notify').state).toBe('interrupted');
  expect(scriptCalls(runCheck)).toHaveLength(1);
});

test('a script that times out says so', async () => {
  const { repo } = await atStage('S-1', 'notify', checks(['timeout']), withScriptStage());
  const ask = openAsk(repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'script', title: 'notify: script failed', options: ['run again', 'cancel'] });
  expect(ask.body.startsWith('timed out')).toBe(true);
  expect(ask.body).not.toMatch(/exit|code/); // it holds no exit code
});

test('a script whose worktree is no longer a folder of its own is not run and is asked about', async () => {
  const runCheck = checks(['fail:boom']);
  const { engine, repo } = await atStage('S-1', 'notify', runCheck, withScriptStage());
  rmSync(repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path, { recursive: true }); // where the script would run
  await answer(engine, repo, 'S-1', 'run again');
  expect(scriptCalls(runCheck)).toHaveLength(1); // nothing was run the second time
  const ask = openAsk(repo, 'S-1');
  expect(ask).toMatchObject({ kind: 'script', title: 'notify: script failed', options: ['run again', 'cancel'] });
  expect(ask.body.startsWith('failed')).toBe(true);
  expect(readFileSync(/(\/\S+\.txt)$/.exec(ask.body)![1]!, 'utf8')).toContain('is no longer a folder of its own');
  expect(runOf(repo, 'notify').state).toBe('checking');
});

test('a script on a persona stage runs after the commit and before the pass', async () => {
  const events: string[] = [];
  const scripted = checks();
  const runCheck: typeof scripted = Object.assign((...a: Parameters<typeof scripted>) => {
    events.push(a[0].includes('/scripts/') ? 'check @script' : `check ${a[0]}`);
    return scripted(...a);
  }, { calls: scripted.calls });
  const env = await started('S-1', SCRIPTED_BUILD, runCheck);
  const { engine, repo, git } = env;
  const commit = git.commit;
  git.commit = async (co, ...rest) => {
    events.push(`git.commit ${repo.worktreesFor('S-1').find(w => w.path === co.path)!.repo}`);
    return commit(co, ...rest);
  };
  const log = repo.log.bind(repo);
  repo.log = e => {
    if (e.action === 'stage.pass') events.push('stage.pass');
    log(e);
  };
  const order = () => events;
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  await engine.idle();
  expect(order()).toEqual(['git.commit api', 'check @script', 'stage.pass']);
  expect(runOf(repo, 'build')).toMatchObject({ state: 'passed', proof: 'reported' });
  expect(scripted.calls[0]!.command).toContain(copyOf('S-1', 1, 'build'));
  expect(repo.getTicket('S-1')!.stageId).toBe('review');
});

test('a failing script on a persona stage is asked about, and "run again" goes on to the pass without a second commit', async () => {
  const runCheck = checks(['fail:no network', 'ok']);
  const { engine, repo, git } = await started('S-1', SCRIPTED_BUILD, runCheck);
  git.edit(repo.worktreesFor('S-1')[0]!.path, [{ path: 'src/a.ts', status: 'M' }]);
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  await engine.idle();
  expect(openAsk(repo, 'S-1')).toMatchObject({ kind: 'script', title: 'build: script failed', options: ['run again', 'cancel'] });
  expect(runOf(repo, 'build').state).toBe('checking');
  await answer(engine, repo, 'S-1', 'run again');
  expect(scriptCalls(runCheck)).toHaveLength(2);
  expect(runOf(repo, 'build')).toMatchObject({ state: 'passed', proof: 'reported' });
  expect(repo.runsFor('S-1').filter(r => r.stageId === 'build')).toHaveLength(1);
  expect(repo.logFor('S-1').filter(e => e.action === 'stage.commit')).toHaveLength(1);
});

test('a gate\'s approval on a persona stage is carried out once its script passed, also after the script failed first', async () => {
  const stages = [{ id: 'build', owner: 'skeptic', prompt: 'prompts/build.md', gate: 'human', script: 'scripts/ok.ts' }, { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md' }];
  const runCheck = checks(['fail:boom', 'ok']);
  const { engine, repo } = await started('S-1', { stages }, runCheck);
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  await engine.idle();
  const gate = openAsk(repo, 'S-1');
  expect(gate.kind).toBe('gate');
  expect(scriptCalls(runCheck)).toEqual([]); // nothing runs before the gate
  await answer(engine, repo, 'S-1', 'approve');
  expect(openAsk(repo, 'S-1').kind).toBe('script');
  expect(repo.getAsk(gate.id)!.appliedAt).toBeNull(); // the approval is not carried out yet
  await answer(engine, repo, 'S-1', 'run again');
  expect(runOf(repo, 'build')).toMatchObject({ state: 'passed', proof: 'reported' });
  expect(repo.getAsk(gate.id)!.appliedAt).not.toBeNull();
  expect(repo.logFor('S-1').find(e => e.action === 'stage.pass')!.actor).toBe('human');
  expect(repo.getTicket('S-1')!.stageId).toBe('review');
});

test('a script that already succeeded is not run again when the stage is re-entered', async () => {
  const runCheck = checks();
  const { engine, repo } = await started('S-1', SCRIPTED_BUILD, runCheck);
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  await engine.idle();
  const run = runOf(repo, 'build');
  expect(readFileSync(copyOf('S-1', 1, 'build').replace(/\.ts$/, '.state'), 'utf8')).toBe('ok');
  let passes = 0;
  await engine.op(core => {
    const ticket = core.ticket('S-1');
    const again = { ...core, passRun: async () => void passes++ }; // the pass itself was made: only that it is gone on to is looked at
    return afterCommit(again, ticket, run, core.stage(ticket, 'build'), 'reported', 'ok', 'persona:minimalist');
  });
  await engine.idle();
  expect(passes).toBe(1);
  expect(scriptCalls(runCheck)).toHaveLength(1);
});

test('a pass that throws after the script fails the run and is not lost', async () => { // m3
  const { engine, repo } = await started('S-1', SCRIPTED_BUILD, checks());
  const setRunState = repo.setRunState.bind(repo);
  let thrown = false;
  repo.setRunState = (id, to, patch) => {
    if (to === 'passed' && !thrown) {
      thrown = true;
      throw new Error('disk full');
    }
    return setRunState(id, to, patch);
  };
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  await engine.idle();
  expect(thrown).toBe(true);
  expect(runOf(repo, 'build').state).toBe('failed');
  expect(repo.logFor('S-1').find(e => e.action === 'stage.fail')!.reason).toContain('disk full');
  expect(repo.getTicket('S-1')!.state).toBe('failed');
});

test('a script runs in a dry run too', async () => {
  const runCheck = checks();
  const { engine, repo } = await setup(withScriptStage(), runCheck);
  await engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await engine.startTicket('S-1', { dry: true });
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  await engine.idle();
  expect(scriptCalls(runCheck)).toHaveLength(1);
  expect(runOf(repo, 'notify').state).toBe('passed');
});

test('the real runner gives the script KEEP_ENV only', async () => {
  const stages = [
    { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' },
    { id: 'notify', script: 'scripts/context.ts' }, { id: 'notify2', script: 'scripts/no-token.ts' },
  ];
  const { engine, repo } = await started('S-1', { stages });
  const worktree = repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path;
  const build = liveRun(repo);
  const stepOf = (n: number, stageId: string) => engine.op(core => {
    const ticket = core.ticket('S-1');
    return scriptStep(core, ticket, { ...build, n, stageId }, core.stage(ticket, stageId));
  });
  const saved = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'x';
  try {
    const first = await stepOf(2, 'notify');
    expect((await realRunCheck(first.command, first.cwd, 30_000).result)).toMatchObject({ code: 0, timedOut: false });
    expect(existsSync(join(worktree, 'seen.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(worktree, 'seen.json'), 'utf8'))).toMatchObject({ ticket: { key: 'S-1' }, stage: 'notify' });
    const step = await stepOf(3, 'notify2');
    const second = realRunCheck(step.command, step.cwd, 30_000);
    expect((await second.result).code).toBe(0); // GH_TOKEN did not reach it; HOME did (KEEP_ENV)
  } finally {
    if (saved === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = saved;
  }
});

test('a script-only stage with a human gate asks first: its script runs only after the approval, once', async () => {
  const runCheck = checks();
  const { engine, repo } = await atStage('S-1', 'notify', runCheck, withScriptStage('scripts/ok.ts', { gate: 'human' }));
  expect(repo.openAsks().map(a => `${a.kind} ${a.type}`)).toEqual(['gate approve']);
  expect(openAsk(repo, 'S-1').body).toContain('has not run yet');
  expect(runOf(repo, 'notify').state).toBe('waiting_gate');
  expect(scriptCalls(runCheck)).toEqual([]); // nothing has run
  expect(existsSync(copyOf('S-1', 2, 'notify'))).toBe(false);
  await answer(engine, repo, 'S-1', 'approve');
  expect(scriptCalls(runCheck)).toHaveLength(1);
  expect(runOf(repo, 'notify')).toMatchObject({ state: 'passed', proof: 'verified', summary: 'script scripts/ok.ts succeeded' });
  expect(repo.getTicket('S-1')!.state).toBe('done');
});

test('a rejected gate on a script-only stage runs no script', async () => {
  const runCheck = checks();
  const { engine, repo } = await atStage('S-1', 'notify', runCheck, withScriptStage('scripts/ok.ts', { gate: 'human', max_attempts: 1 }));
  await engine.answerAsk(openAsk(repo, 'S-1').id, { answer: 'reject', note: 'not yet' });
  await engine.idle();
  expect(runOf(repo, 'notify').state).toBe('rejected');
  expect(scriptCalls(runCheck)).toEqual([]);
});

test('a failing script\'s "run again" waits queued for a ticket slot when none is free', async () => {
  const runCheck = checks(['fail:boom', 'ok']);
  const { engine, repo } = await atStage('S-1', 'notify', runCheck, { ...withScriptStage(), limits: { max_active_tickets: 1, max_agents: 2 } });
  await engine.addTicket({ project: 'shop', key: 'S-2', title: 'Second', body: 'Body' });
  await engine.startTicket('S-2'); // S-1 waits on the human: its slot is S-2's now
  expect(repo.getTicket('S-2')!.state).toBe('active');
  const ask = openAsk(repo, 'S-1');
  await answer(engine, repo, 'S-1', 'run again');
  expect(repo.getTicket('S-1')!.state).toBe('queued');
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(scriptCalls(runCheck)).toHaveLength(1);
  await engine.cancelTicket('S-2');
  await engine.idle();
  expect(scriptCalls(runCheck)).toHaveLength(2);
  expect(repo.runsFor('S-1').filter(r => r.stageId === 'notify').map(r => r.state)).toEqual(['passed']);
});

test('a queued ticket at a script-only stage does not wait for an agent slot', async () => {
  // S-2's flow starts with a script: it is started while S-1 holds the project's only agent slot.
  const stages = [{ id: 'notify', script: 'scripts/ok.ts' }, { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }];
  const runCheck = checks();
  const { engine, repo } = await setup({ stages, limits: { max_agents: 1, max_active_tickets: 2 } }, runCheck);
  for (const key of ['S-1', 'S-2']) await engine.addTicket({ project: 'shop', key, title: key, body: 'B' });
  await engine.startTicket('S-1');
  await engine.idle();
  expect(liveRun(repo)).toMatchObject({ ticket: 'S-1', stageId: 'build' }); // S-1 has the agent slot
  await engine.startTicket('S-2');
  await engine.idle();
  expect(repo.runsFor('S-2').find(r => r.stageId === 'notify')!.state).toBe('passed'); // it ran with no agent slot free
  expect(repo.getTicket('S-2')).toMatchObject({ state: 'queued', stageId: 'build' }); // and waits for one at build
  expect(runCheck.calls).toHaveLength(2);
});

test('a pass that throws after the script of a gated stage still marks the gate\'s answer applied', async () => {
  const stages = [{ id: 'build', owner: 'skeptic', prompt: 'prompts/build.md', gate: 'human', script: 'scripts/ok.ts' }];
  const { engine, repo } = await started('S-1', { stages }, checks());
  await engine.agentDone({ runId: liveRun(repo).id }, pass);
  await engine.idle();
  const gate = openAsk(repo, 'S-1');
  const setRunState = repo.setRunState.bind(repo);
  repo.setRunState = (id, to, patch) => {
    if (to === 'passed') throw new Error('disk full');
    return setRunState(id, to, patch);
  };
  await answer(engine, repo, 'S-1', 'approve');
  expect(runOf(repo, 'build').state).toBe('failed');
  expect(repo.getAsk(gate.id)!.appliedAt).not.toBeNull();
});

test('a remember stage has no run yet: it fails at its start with a fixed text', async () => {
  const stage = { id: 'remember', keeper: 'keeper', maxAttempts: 1, timeoutMin: 20, selfAudit: false };
  await expect(startOwnerless({} as Core, {} as never, {} as never, stage)).rejects.toThrow('remember arrives with Task 9');
});

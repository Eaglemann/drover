import { afterEach, expect, test } from 'bun:test';
import { takeOver } from '../../src/engine/control';
import type { Repo } from '../../src/store/repo';
import { answer, atStage, checks, edited, liveRun, openAsk, teardown, writeDefaultScope } from './helpers';

afterEach(teardown);

const HOUR = 3600_000;
const TAKEN = 'a human has taken over ticket S-1; wait until it is handed back';
const actions = (repo: Repo) => repo.logFor('S-1').map(e => e.action);

/** S-1 at build, its check failing three times: the stopped-stage ask is open. */
async function stoppedAtBuild() {
  const env = await atStage('S-1', 'build', checks(['fail:x', 'fail:y', 'fail:z']));
  const run = liveRun(env.repo);
  for (let i = 0; i < 3; i++) {
    edited(env, 'S-1');
    await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'built' });
    await env.engine.idle();
  }
  expect(openAsk(env.repo, 'S-1').kind).toBe('stopped_stage');
  return { ...env, run };
}

test('take over stops timers, keeps the pane and marks the ticket', async () => {
  const { engine, repo, herdr, clock } = await atStage('S-1', 'build');
  const run = liveRun(repo);
  const promptsBefore = herdr.calls.filter(c => c.method === 'prompt').length;
  await engine.op(core => takeOver(core, core.ticket('S-1')));
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'paused', takenOver: true });
  expect(repo.logFor('S-1').at(-1)).toMatchObject({ action: 'ticket.takeover', actor: 'human' });
  clock.t += 3 * HOUR;
  await engine.tick();
  await engine.idle();
  expect(herdr.calls.filter(c => c.method === 'prompt').length).toBe(promptsBefore);
  expect(herdr.calls.some(c => c.method === 'closePane' && c.args[0] === run.paneId)).toBe(false);
  expect(repo.getRun(run.id)!.state).toBe('working');
});

test('a stopped stage answered take over is taken over', async () => {
  const { engine, repo, run } = await stoppedAtBuild();
  const ask = openAsk(repo, 'S-1');
  await answer(engine, repo, 'S-1', 'take over');
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'paused', takenOver: true });
  expect(repo.getAsk(ask.id)!.appliedAt).not.toBeNull();
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(actions(repo).slice(-2)).toEqual(['ticket.takeover', 'ask.apply']);
});

test('a stopped stage whose pane is gone cannot be taken over: the answer is refused and the ask stays open', async () => {
  const { engine, repo, herdr, run } = await stoppedAtBuild();
  const ask = openAsk(repo, 'S-1');
  const entries = repo.logFor('S-1').length;
  herdr.killPane(run.paneId!);
  await expect(engine.answerAsk(ask.id, { answer: 'take over' })).rejects.toMatchObject({ code: 'bad_state', message: 'ticket S-1 has no agent pane to take over' });
  expect(repo.getAsk(ask.id)).toMatchObject({ state: 'open', answer: null });
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'waiting_human', takenOver: false });
  expect(actions(repo).slice(entries)).not.toContain('ask.answer');
});

test('a reject-limit take over is a plain pause', async () => {
  const env = await atStage('S-1', 'review');
  for (let i = 1; i <= 3; i++) {
    if (i > 1) {
      await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' }); // build, back to review
      await env.engine.idle();
    }
    await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'reject', summary: `reject ${i}` });
    await env.engine.idle();
  }
  expect(openAsk(env.repo, 'S-1').kind).toBe('reject_limit');
  await answer(env.engine, env.repo, 'S-1', 'take over');
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'paused', takenOver: false });
  expect(actions(env.repo)).not.toContain('ticket.takeover');
});

test('take over with no agent pane is refused', async () => {
  const { engine, repo } = await atStage('S-1', 'test'); // a human-owned stage: no pane
  await expect(engine.op(core => takeOver(core, core.ticket('S-1')))).rejects.toMatchObject({ code: 'bad_state', message: 'ticket S-1 has no agent pane to take over' });
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'waiting_human', takenOver: false });
});

test('take over of a paused ticket is refused', async () => {
  const { engine, repo } = await atStage('S-1', 'build');
  await engine.pauseTicket('S-1');
  await expect(engine.op(core => takeOver(core, core.ticket('S-1')))).rejects.toMatchObject({ code: 'bad_state', message: 'ticket S-1 has no agent pane to take over' });
  expect(repo.getTicket('S-1')!.takenOver).toBe(false);
});

test('done while taken over is refused', async () => {
  const { engine, repo } = await atStage('S-1', 'build');
  const runId = liveRun(repo).id;
  await engine.op(core => takeOver(core, core.ticket('S-1')));
  await expect(engine.agentDone({ runId }, { status: 'pass', summary: 'x' })).rejects.toMatchObject({ code: 'bad_state', message: TAKEN });
  expect(repo.getRun(runId)!.state).toBe('working');
});

test('an agent ask while taken over is refused', async () => {
  const { engine, repo } = await atStage('S-1', 'build');
  const runId = liveRun(repo).id;
  await engine.op(core => takeOver(core, core.ticket('S-1')));
  await expect(engine.raiseAsk({ runId }, { type: 'question', title: 'Q?' })).rejects.toMatchObject({ code: 'bad_state', message: TAKEN });
  expect(repo.openAsks()).toEqual([]);
});

test('hand back resumes with a fresh round count and clears the mark', async () => {
  const { engine, repo, run } = await stoppedAtBuild();
  await answer(engine, repo, 'S-1', 'take over');
  await engine.resumeTicket('S-1');
  await engine.idle();
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'active', takenOver: false });
  expect(liveRun(repo)).toMatchObject({ id: run.id, state: 'working', round: 1 });
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'done now' }); // taken again
  await engine.idle();
  expect(repo.getRun(run.id)!.state).not.toBe('working');
});

test('hand back with an answer waiting is a fresh round count too: the next failing check does not stop the stage', async () => {
  const env = await atStage('S-1', 'build', checks(['fail:x', 'fail:y', 'fail:z', 'fail:w']));
  const { engine, repo, herdr } = env;
  const run = liveRun(repo);
  for (let i = 0; i < 3; i++) {
    edited(env, 'S-1');
    await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'built' });
    await engine.idle();
  }
  await answer(engine, repo, 'S-1', 'take over');
  expect(repo.getRun(run.id)).toMatchObject({ round: 3, lastOutput: 'api\nz' });
  // A denied call of the agent while taken over (daemon/agents.ts records the grant and queues its ask), approved meanwhile.
  const grant = repo.insertGrant({ ticket: 'S-1', runId: run.id, kind: 'once', key: 'shell:git push', detail: '{}', state: 'pending', askId: null });
  await engine.raiseGrantAsk(run.id, grant.id, 'push: git push', 'body');
  const ask = openAsk(repo, 'S-1');
  await answer(engine, repo, 'S-1', 'approve');
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'paused', takenOver: true });
  await engine.resumeTicket('S-1');
  await engine.idle();
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'active', takenOver: false });
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 1 });
  expect(herdr.prompts(run.paneId!).at(-1)).toBe(`Approved: your ask ${ask.id}. Retry what was denied.`);
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'built' });
  await engine.idle();
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', round: 2 });
  expect(repo.openAsks()).toEqual([]);
  expect(repo.getTicket('S-1')!.state).toBe('active');
});

test('a run waiting at its gate cannot be taken over', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  const run = liveRun(repo);
  writeDefaultScope(run);
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'spec' });
  await engine.idle();
  expect(repo.getRun(run.id)).toMatchObject({ state: 'waiting_gate', paneId: run.paneId });
  await expect(engine.op(core => takeOver(core, core.ticket('S-1')))).rejects.toMatchObject({
    code: 'bad_state', message: 'cannot take over ticket S-1: its spec stage waits at its gate; answer the gate ask instead',
  });
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'waiting_human', takenOver: false });
});

test('a take over carrying out an answer checks the ticket and its run itself', async () => {
  const { engine, repo } = await atStage('S-1', 'test'); // a human-owned stage: no pane
  const ask = openAsk(repo, 'S-1');
  await expect(engine.op(core => takeOver(core, core.ticket('S-1'), ask))).rejects.toMatchObject({ code: 'bad_state', message: 'ticket S-1 has no agent pane to take over' });
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'waiting_human', takenOver: false });
  expect(repo.getAsk(ask.id)!.appliedAt).toBeNull();
});

test('moving a taken-over ticket ends the take over', async () => {
  const { engine, repo } = await atStage('S-1', 'build');
  await engine.op(core => takeOver(core, core.ticket('S-1')));
  await engine.moveTicket('S-1', 'build');
  await engine.idle();
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'active', takenOver: false });
});

test('resume refuses when herdr cannot be read and changes nothing', async () => {
  const { engine, repo, herdr } = await atStage('S-1', 'build');
  const run = liveRun(repo);
  await engine.op(core => takeOver(core, core.ticket('S-1')));
  const entries = repo.logFor('S-1').length;
  herdr.failNext('snapshot');
  // The server maps the engine's `failed` to the socket code herdr_failed.
  await expect(engine.resumeTicket('S-1')).rejects.toMatchObject({ code: 'failed', message: 'cannot resume S-1: herdr cannot be read; try again' });
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'paused', takenOver: true });
  expect(repo.getRun(run.id)).toMatchObject({ state: 'working', paneId: run.paneId });
  expect(repo.logFor('S-1').slice(entries).map(e => e.action)).not.toContain('ticket.resume');
  await engine.resumeTicket('S-1'); // herdr is back
  expect(repo.getTicket('S-1')).toMatchObject({ state: 'active', takenOver: false });
  expect(liveRun(repo).id).toBe(run.id);
});

test('an unapplied gate answer on a paused ticket is applied by resume', async () => {
  const { engine, repo } = await atStage('S-1', 'spec');
  const run = liveRun(repo);
  writeDefaultScope(run);
  await engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'spec' });
  await engine.idle();
  expect(repo.getRun(run.id)!.state).toBe('waiting_gate');
  const gate = openAsk(repo, 'S-1');
  expect(gate.kind).toBe('gate');
  repo.answerAsk(gate.id, 'approve', null); // recorded; the daemon stopped before carrying it out
  await engine.pauseTicket('S-1');
  await engine.resumeTicket('S-1');
  await engine.idle();
  expect(repo.getTicket('S-1')).toMatchObject({ stageId: 'build', state: 'active' });
  expect(repo.getAsk(gate.id)!.appliedAt).not.toBeNull();
  expect(repo.getRun(run.id)!.state).toBe('passed');
});

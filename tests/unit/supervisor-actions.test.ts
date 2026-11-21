import { afterEach, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { turnCli } from '../../src/agents/channel';
import { resume } from '../../src/engine/control';
import { supervisorPause, supervisorRestart } from '../../src/engine/proposals';
import { stopStage } from '../../src/engine/rounds';
import { turnHandlers } from '../../src/daemon/turns';
import { classify } from '../../src/policy/shell-class';
import { feedbackPath, liveRun, openAsk, setup, teardown, withSupervisor } from './helpers';

afterEach(teardown);

const RESTARTED = 'The previous agent stopped responding; drover\'s supervisor restarted the stage.';

/** S-1 at its one stage, build (a fake agent), with the fixture's dispatcher holding `can` as its supervisor. */
async function atBuild(can = 'read_code, restart_agent, pause_ticket') {
  const env = await setup({ ...withSupervisor(), stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  writeFileSync(`${env.projectRoot}/personas/dispatcher.md`, `---\nagent: fake\ncan: [${can}]\n---\nYou draft the answer from the ticket's files.\n`);
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  /** The live build run stops for `cause`, as the round timer or its check would stop it; returns the turn on its stop ask. */
  const stop = async (cause: string) => {
    const run = liveRun(env.repo);
    await env.engine.op(core => {
      const ticket = core.ticket('S-1');
      stopStage(core, ticket, run, core.stage(ticket, 'build'), cause, 'the output');
    });
    const ask = openAsk(env.repo, 'S-1');
    const turn = env.repo.liveTurns()[0]!;
    expect(turn.askId).toBe(ask.id);
    return { run, ask, turn };
  };
  const question = async () => {
    const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
    return { ask, turn: env.repo.liveTurns()[0]! };
  };
  return { ...env, stop, question };
}

test('pause by the supervisor pauses the ticket and leaves the ask', async () => {
  const { engine, repo, herdr, question } = await atBuild();
  const { ask, turn } = await question();
  await engine.op(core => supervisorPause(core, turn.id, 'the ticket names no queue; a human should look'));
  expect(repo.getTicket('S-1')!.state).toBe('paused');
  expect(repo.getAsk(ask.id)!.state).toBe('open');
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'paused' });
  expect((await herdr.snapshot()).some(p => p.paneId === turn.paneId)).toBe(false);
  expect(repo.logFor('S-1').find(e => e.action === 'ticket.pause')).toMatchObject({ actor: 'supervisor', reason: 'the ticket names no queue; a human should look' });
  expect(repo.liveTurns()).toEqual([]);
  await engine.op(core => resume(core, core.ticket('S-1')));
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human'); // the ask waits for the human, with no second turn
  expect(repo.liveTurns()).toEqual([]);
});

test('pause without pause_ticket is not_permitted', async () => {
  const { engine, repo, question } = await atBuild('read_code, restart_agent');
  const { turn } = await question();
  await expect(engine.op(core => supervisorPause(core, turn.id, 'stop'))).rejects.toMatchObject({ code: 'not_permitted', message: 'persona dispatcher may not pause a ticket' });
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(repo.getTurn(turn.id)!.state).toBe('working');
});

test.each([[''], ['a\nb'], ['x'.repeat(201)], ['bad‮name']])('pause with reason %p is bad_params', async reason => {
  const { engine, repo, question } = await atBuild();
  const { turn } = await question();
  await expect(engine.op(core => supervisorPause(core, turn.id, reason))).rejects.toMatchObject({
    code: 'bad_params', message: 'the reason must be one line of 1 to 200 characters, with no control characters',
  });
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(repo.getTurn(turn.id)!.state).toBe('working');
});

test('a reason of 200 characters is taken', async () => {
  const { engine, repo, question } = await atBuild();
  const { turn } = await question();
  await engine.op(core => supervisorPause(core, turn.id, 'x'.repeat(200)));
  expect(repo.getTicket('S-1')!.state).toBe('paused');
});

test('restart on a timed-out stop starts a fresh agent once per stage', async () => {
  const { engine, repo, herdr, stop } = await atBuild();
  const first = await stop('timed out');
  await engine.op(core => supervisorRestart(core, first.turn.id));
  expect(repo.getRun(first.run.id)!.state).toBe('interrupted');
  expect(repo.getAsk(first.ask.id)).toMatchObject({ state: 'answered', answer: 'superseded' });
  expect(herdr.calls).toContainEqual({ method: 'closePane', args: [first.run.paneId] });
  expect(repo.getTurn(first.turn.id)).toMatchObject({ state: 'ended', outcome: 'restarted' });
  expect(repo.logFor('S-1').find(e => e.action === 'supervisor.restart')).toMatchObject({ actor: 'supervisor', reason: `build: ask ${first.ask.id}` });
  const again = liveRun(repo);
  expect(again).toMatchObject({ stageId: 'build', n: first.run.n + 1, state: 'working' });
  expect(readFileSync(feedbackPath(again), 'utf8')).toBe(`${RESTARTED}\n`);
  expect(repo.getTicket('S-1')!.state).toBe('active');

  const second = await stop('timed out');
  await expect(engine.op(core => supervisorRestart(core, second.turn.id))).rejects.toMatchObject({
    code: 'not_permitted', message: 'drover\'s supervisor restarted build of ticket S-1 once already; the human decides',
  });
  expect(repo.getAsk(second.ask.id)!.state).toBe('open');
  expect(repo.getRun(second.run.id)!.state).toBe('working');
  expect(repo.getTurn(second.turn.id)!.state).toBe('working');
});

test.each([['the close fails', 'closePane'], ['herdr cannot be read', 'snapshot']] as const)('restart is refused, with nothing written, when %s', async (_, method) => {
  const { engine, repo, herdr, stop } = await atBuild();
  const { ask, run, turn } = await stop('timed out');
  const runs = repo.runsFor('S-1').length;
  herdr.failNext(method);
  await expect(engine.op(core => supervisorRestart(core, turn.id))).rejects.toMatchObject({
    code: 'herdr_failed', message: 'drover could not close the stopped agent\'s pane, so no fresh agent is started; the stop waits for the human',
  });
  expect(repo.getAsk(ask.id)!.state).toBe('open');
  expect(repo.getRun(run.id)!.state).toBe('working');
  expect(repo.runsFor('S-1').length).toBe(runs);
  expect(repo.getTurn(turn.id)!.state).toBe('working');
  expect(repo.getTicket('S-1')!.state).toBe('waiting_human');
  expect(repo.logFor('S-1').some(e => e.action === 'supervisor.restart')).toBe(false);
});

test('restart of a stop whose pane is gone starts the fresh agent', async () => {
  const { engine, repo, herdr, stop } = await atBuild();
  const { run, turn } = await stop('timed out');
  await herdr.closePane(run.paneId!); // closed by hand: there is nothing to close
  await engine.op(core => supervisorRestart(core, turn.id));
  expect(repo.getTurn(turn.id)!.outcome).toBe('restarted');
  expect(liveRun(repo)).toMatchObject({ stageId: 'build', n: run.n + 1 });
});

test('restart on a stop for rounds used up is not_permitted', async () => {
  const { engine, repo, stop } = await atBuild();
  const { ask, run, turn } = await stop('rounds used up');
  await expect(engine.op(core => supervisorRestart(core, turn.id))).rejects.toMatchObject({
    code: 'not_permitted', message: `ask ${ask.id} is not the stop of an agent that timed out`,
  });
  expect(repo.getAsk(ask.id)!.state).toBe('open');
  expect(repo.getRun(run.id)!.state).toBe('working');
});

test('restart on a question is not_permitted, and so is restart without restart_agent', async () => {
  const one = await atBuild();
  const { ask, turn } = await one.question();
  await expect(one.engine.op(core => supervisorRestart(core, turn.id))).rejects.toMatchObject({ code: 'not_permitted', message: `ask ${ask.id} is not the stop of an agent that timed out` });
  teardown();
  const two = await atBuild('read_code, pause_ticket');
  const stopped = await two.stop('timed out');
  await expect(two.engine.op(core => supervisorRestart(core, stopped.turn.id))).rejects.toMatchObject({ code: 'not_permitted', message: 'persona dispatcher may not restart an agent' });
  expect(two.repo.getAsk(stopped.ask.id)!.state).toBe('open');
});

test('a turn that has ended can neither pause nor restart', async () => {
  const { engine, repo, question } = await atBuild();
  const { ask, turn } = await question();
  await engine.answerAsk(ask.id, { answer: 'mine' });
  expect(repo.getTurn(turn.id)!.state).toBe('ended');
  await expect(engine.op(core => supervisorPause(core, turn.id, 'stop'))).rejects.toMatchObject({ code: 'no_active_turn' });
  await expect(engine.op(core => supervisorRestart(core, turn.id))).rejects.toMatchObject({ code: 'no_active_turn' });
});

test('pause and restart are a turn\'s own commands, taken through the channel', async () => {
  const { engine, repo, stop } = await atBuild();
  const h = turnHandlers(engine, repo);
  const { turn } = await stop('timed out');
  expect(classify(`${turnCli(turn.id)} pause --reason "look"`, turnCli(turn.id))).toBe('drover');
  expect(classify(`${turnCli(turn.id)} restart`, turnCli(turn.id))).toBe('drover');
  expect(() => h.pause!(turn, { reason: 7 })).toThrow('reason must be a string');
  expect(await h.restart!(turn, {})).toEqual({ ok: true });
  expect(repo.getTurn(turn.id)!.outcome).toBe('restarted');
  const next = await stop('rounds used up');
  expect(await h.pause!(next.turn, { reason: 'look' })).toEqual({ ok: true });
  expect(repo.getTicket('S-1')!.state).toBe('paused');
});

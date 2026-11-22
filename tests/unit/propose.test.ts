import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { turnDir } from '../../src/agents/channel';
import { checkSource, propose } from '../../src/engine/proposals';
import { ticketDir } from '../../src/paths';
import { evaluate } from '../../src/policy/evaluate';
import { supervisorPolicy } from '../../src/policy/run-policy';
import type { AskType } from '../../src/types';
import { atStage, liveRun, runDirOf, teardown, withSupervisor } from './helpers';

afterEach(teardown);

/** S-1 at build with a supervisor, its agent asking; the turn for that ask. */
async function asked(type: AskType = 'question', options?: string[]) {
  const env = await atStage('S-1', 'build', undefined, withSupervisor());
  const ask = await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type, title: 'Which queue?', options });
  const turn = env.repo.liveTurns()[0]!;
  return { ...env, ask, askId: ask.id, turn };
}

test('a proposal is stored, logged and ends the turn', async () => {
  const { engine, repo, herdr, askId, turn } = await asked();
  const p = await engine.op(core => propose(core, turn.id, { askId, answer: 'the job queue', source: 'ticket.md' }));
  expect(p).toMatchObject({ askId, turnId: turn.id, answer: 'the job queue', source: 'ticket.md', sourceOk: true, state: 'open' });
  expect(repo.proposalFor(askId)).toEqual(p);
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'proposed' });
  expect(repo.logFor('S-1').find(e => e.action === 'propose')).toMatchObject({ actor: 'supervisor', reason: `${askId}: the job queue`, source: 'ticket.md' });
  expect((await herdr.snapshot()).some(x => x.paneId === turn.paneId)).toBe(false);
  expect(repo.getAsk(askId)!.state).toBe('open'); // the human accepts it, or not
  expect(repo.liveTurns()).toEqual([]); // and its ask gets no other turn
});

test('the logged reason cuts the answer to 80 characters', async () => {
  const { engine, repo, askId, turn } = await asked();
  await engine.op(core => propose(core, turn.id, { askId, answer: 'é'.repeat(100), source: 'ticket.md' }));
  expect(repo.logFor('S-1').find(e => e.action === 'propose')!.reason).toBe(`${askId}: ${'é'.repeat(80)}`);
});

test.each([
  ['', 'bad_proposal'], ['a\nb', 'bad_proposal'], ['x'.repeat(2001), 'bad_proposal'], ['ok\u202e', 'bad_proposal'], ['a\u2028b', 'bad_proposal'], ['tab\there', 'bad_proposal'], ['   ', 'bad_proposal'],
])('answer %p is refused with %s and nothing changes', async (answer, code) => {
  const { engine, repo, askId, turn } = await asked();
  await expect(engine.op(core => propose(core, turn.id, { askId, answer, source: 'ticket.md' }))).rejects.toMatchObject({
    code, message: 'the answer must be one line of 1 to 2000 characters, with no control characters',
  });
  expect(repo.proposalFor(askId)).toBeNull();
  expect(repo.getTurn(turn.id)!.state).toBe('working');
  expect(repo.getAsk(askId)!.state).toBe('open');
});

test('an answer of 2000 characters is taken', async () => {
  const { engine, askId, turn } = await asked();
  expect(await engine.op(core => propose(core, turn.id, { askId, answer: 'x'.repeat(2000), source: 'ticket.md' }))).toMatchObject({ answer: 'x'.repeat(2000) });
});

test('a choice answer must be one of the options', async () => {
  const { engine, repo, askId, turn } = await asked('choice', ['redis', 'in-process']);
  await expect(engine.op(core => propose(core, turn.id, { askId, answer: 'memcached', source: 'ticket.md' }))).rejects.toMatchObject({
    code: 'bad_proposal', message: 'the answer must be one of the ask\'s options: redis, in-process',
  });
  expect(repo.proposalFor(askId)).toBeNull();
  expect(await engine.op(core => propose(core, turn.id, { askId, answer: 'in-process', source: 'ticket.md' }))).toMatchObject({ answer: 'in-process' });
});

test.each([[''], ['a\nb'], ['x'.repeat(1025)], ['a\u001b[31m.md'], ['ticket\u202e.md'], ['a\tb']])('source %p is refused', async source => {
  const { engine, repo, askId, turn } = await asked();
  await expect(engine.op(core => propose(core, turn.id, { askId, answer: 'yes', source }))).rejects.toMatchObject({ code: 'bad_proposal', message: '--source must name a file' });
  await expect(engine.op(core => propose(core, turn.id, { askId, answer: 'yes' }))).rejects.toMatchObject({ code: 'bad_proposal', message: '--source must name a file' });
  expect(repo.proposalFor(askId)).toBeNull();
  expect(repo.getTurn(turn.id)!.state).toBe('working');
});

test.each([
  [{ none: true, answer: 'yes' }], [{ none: true, source: 'ticket.md' }], [{}],
])('%p is bad_params', async p => {
  const { engine, repo, askId, turn } = await asked();
  await expect(engine.op(core => propose(core, turn.id, { askId, ...p }))).rejects.toMatchObject({ code: 'bad_params' });
  expect(repo.getTurn(turn.id)!.state).toBe('working');
});

test('a proposal for another ask is wrong_ask', async () => {
  const { engine, repo, askId, turn } = await asked();
  await expect(engine.op(core => propose(core, turn.id, { askId: askId + 1, answer: 'yes', source: 'ticket.md' }))).rejects.toMatchObject({
    code: 'wrong_ask', message: `this supervisor run is for ask ${askId}`,
  });
  expect(repo.getTurn(turn.id)!.state).toBe('working');
  expect(repo.proposalFor(askId)).toBeNull();
});

test('a proposal after the human answered through the engine is no_active_turn', async () => {
  const { engine, repo, askId, turn } = await asked();
  await engine.answerAsk(askId, { answer: 'mine' });
  expect(repo.getTurn(turn.id)!.outcome).toBe('superseded');
  await expect(engine.op(core => propose(core, turn.id, { askId, answer: 'yes', source: 'ticket.md' }))).rejects.toMatchObject({ code: 'no_active_turn' });
  expect(repo.proposalFor(askId)).toBeNull();
});

test('a proposal on an ask closed behind the engine\'s back is ask_closed and ends the turn', async () => {
  const { engine, repo, askId, turn } = await asked();
  repo.answerAsk(askId, 'mine', null);
  await expect(engine.op(core => propose(core, turn.id, { askId, answer: 'yes', source: 'ticket.md' }))).rejects.toMatchObject({
    code: 'ask_closed', message: `ask ${askId} is no longer open`,
  });
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'superseded' });
  expect(repo.proposalFor(askId)).toBeNull();
});

test('none ends the turn declined and stores nothing', async () => {
  const { engine, repo, askId, turn } = await asked();
  expect(await engine.op(core => propose(core, turn.id, { askId, none: true }))).toBeNull();
  expect(repo.getTurn(turn.id)).toMatchObject({ state: 'ended', outcome: 'declined' });
  expect(repo.proposalFor(askId)).toBeNull();
  expect(repo.logFor('S-1').find(e => e.action === 'propose.none')).toMatchObject({ actor: 'supervisor' });
  expect(repo.getAsk(askId)!.state).toBe('open');
});

test('a source outside the allowed places is stored with sourceOk false', async () => {
  const { engine, repo, askId, turn } = await asked();
  const p = await engine.op(core => propose(core, turn.id, { askId, answer: 'yes', source: '../../../../../../etc/passwd' }));
  expect(p).toMatchObject({ sourceOk: false, source: '../../../../../../etc/passwd', state: 'open' });
  expect(repo.getTurn(turn.id)!.outcome).toBe('proposed');
});

test('checkSource: a regular file in the ticket folder, a worktree or the project, by its real path, that the supervisor may read and that holds no one\'s own word', async () => {
  const { repo, askId, turn } = await asked();
  const ticket = repo.getTicket('S-1')!;
  const wts = repo.worktreesFor('S-1');
  const asker = runDirOf(liveRun(repo));
  const check = (s: string) => checkSource(ticket, repo, turn, s, asker);
  const dir = realpathSync(ticketDir('S-1'));
  const wt = wts[0]!.path;
  const file = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'x');
    return path;
  };
  file(join(wt, 'notes.md'));
  expect(check('ticket.md')).toBe(join(dir, 'ticket.md'));
  expect(check(join(dir, 'ticket.md'))).toBe(join(dir, 'ticket.md'));
  expect(check(join(wt, 'notes.md'))).toMatch(/notes\.md$/);
  expect(check(join(ticket.config!.root, 'drover.yaml'))).toMatch(/drover\.yaml$/);
  expect(check('/etc/passwd')).toBeNull();
  expect(check('../../../../../../etc/passwd')).toBeNull();
  expect(check('missing.md')).toBeNull();
  expect(check('.')).toBeNull(); // the ticket folder itself
  expect(check('notes')).toBeNull(); // a directory
  symlinkSync('/etc/passwd', join(wt, 'out'));
  expect(check(join(wt, 'out'))).toBeNull(); // a link in a worktree to a file outside
  expect(Bun.spawnSync(['mkfifo', join(dir, 'pipe')]).exitCode).toBe(0);
  expect(check('pipe')).toBeNull();
  // What drover keeps from agents, by the policy's read judgement: its own folders, and secrets.
  expect(check(file(join(dir, 'scopes', 'spec.json')))).toBeNull();
  expect(check(file(join(dir, 'diffs', 'x.diff')))).toBeNull();
  expect(check(file(join(wt, '.env')))).toBeNull();
  expect(check(file(join(ticket.config!.root, '.env')))).toBeNull();
  // No one's own word: the ask itself, what the asker wrote, what the daemon wrote down of what agents said, the turn's own files.
  expect(check(`asks/${askId}.md`)).toBeNull();
  expect(check(file(join(asker, 'answer.md')))).toBeNull();
  expect(check(file(join(dir, 'results', '03-build.json')))).toBeNull();
  expect(check(file(join(dir, 'feedback', '03-build.md')))).toBeNull();
  expect(check(file(join(dir, 'notes', '03-01-check-output.txt')))).toBeNull(); // the notes, earlier applied answers among them
  writeFileSync(join(turnDir('S-1', turn.id), 'mine.md'), 'x');
  expect(check(`sup-${turn.id}/mine.md`)).toBeNull();
  expect(check(file(join(dir, 'sup-999', 'x.md')))).toBeNull(); // another turn's directory is not the supervisor's to read either
});

test('a source in the asking run\'s directory is refused although the turn may read it; an earlier run\'s file is taken', async () => {
  const { repo, turn } = await asked();
  const ticket = repo.getTicket('S-1')!;
  const asker = runDirOf(liveRun(repo));
  const said = join(asker, 'answer.md');
  writeFileSync(said, 'use the job queue');
  const readable = (path: string) => evaluate(supervisorPolicy(repo, ticket, turn), { kind: 'read', path: realpathSync(path) }).decision;
  expect(readable(said)).toBe('allow');
  expect(checkSource(ticket, repo, turn, said, asker)).toBeNull();
  const earlier = join(ticketDir('S-1'), '01-intake', 'notes.md');
  writeFileSync(earlier, 'the job queue is in api');
  expect(readable(earlier)).toBe('allow');
  expect(checkSource(ticket, repo, turn, earlier, asker)).toBe(realpathSync(earlier));
});

test('a source in the asking run\'s directory is stored with sourceOk false', async () => {
  const { engine, repo, askId, turn } = await asked();
  writeFileSync(join(runDirOf(liveRun(repo)), 'answer.md'), 'use the job queue');
  const p = await engine.op(core => propose(core, turn.id, { askId, answer: 'the job queue', source: join(runDirOf(liveRun(repo)), 'answer.md') }));
  expect(p).toMatchObject({ sourceOk: false, state: 'open' });
});

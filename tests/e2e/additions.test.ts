import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import './isolate';
import { clearSession, exited, git, herdr, noneLeft, type Server, SERVER_PATTERN, SESSION, skip, startServer, stopServer, timed, waitForPane } from './helpers';
import { until, type World, world } from './world';

// The addendum's five items end to end on a real herdr server (session drover-test), one case each: named flows, the self-audit,
// kept rounds, plan limits and session resume. Every agent is the fake one.
if (skip) console.log(`skipping the additions e2e tests: ${skip}`);

const BUILD = { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' };
const TEST = { id: 'test', owner: 'human', instructions: 'prompts/manual-test.md', on_reject: 'build' };
const REVIEW = { id: 'review', owner: 'skeptic', prompt: 'prompts/review.md', on_reject: 'build' };
const PR = { id: 'pr', owner: 'planner', prompt: 'prompts/pr.md', gate: 'human' };
const write = (file: string, text: string) => ({ write: { file: `WORKTREE:api/${file}`, text } });
const count = (actions: string[], action: string): number => actions.filter(a => a === action).length;
/** The actions of `drover log <key>`, in order: its lines are `<time>  <actor>  <action>  <reason>`. */
const logged = async (w: World, key: string): Promise<string[]> => (await w.drover('log', key)).trimEnd().split('\n').map(l => l.split('  ')[2]!);
const stateOf = async (w: World, key: string) => (await w.json<{ key: string; state: string }[]>('ticket', 'list')).find(t => t.key === key)?.state;

let server: Server | undefined;

describe.skipIf(Boolean(skip))('the addendum\'s five items', () => {
  beforeAll(() => timed('additions beforeAll', async () => {
    clearSession();
    server = await startServer();
  }), 60_000);

  afterAll(() => timed('additions afterAll', async () => {
    try {
      await stopServer(server);
    } finally {
      herdr('session', 'delete', SESSION);
    }
    if (server) expect(exited(server)).toBe(true);
    await noneLeft(SERVER_PATTERN);
    await noneLeft('agents/fake.ts --run');
    await noneLeft('daemon/main.ts');
    await noneLeft('cli/main.ts board');
  }), 90_000);

  // Budget: to the gate 60 s, the board 30 s, to done 60 s.
  test('A1: a ticket added for the bug flow runs only its stages, and an unknown flow is refused', async () => {
    const flows = {
      feature: [{ id: 'intake', owner: 'planner', prompt: 'prompts/intake.md' }, { id: 'spec', owner: 'planner', prompt: 'prompts/spec.md', gate: 'human' }, BUILD, REVIEW, PR],
      bug: [BUILD, REVIEW, PR],
    };
    const w = await world({ overrides: { stages: undefined, flows, default_flow: 'feature' } });
    await w.run(async () => {
      await w.drover('ticket', 'add', 'B-1', '--project', 'shop', '--title', 'x', '--flow', 'bug');
      w.script('B-1', { build: [write('fixed.txt', 'x\n'), 'pass'] });
      await w.drover('ticket', 'start', 'B-1', '--dry');
      const gate = await w.whenAsked('B-1', 'pr ready');
      expect(await w.drover('ticket', 'show', 'B-1')).toContain('flow bug');
      // While it runs (it waits at its last stage's gate) the board has it in the row of its flow, under the columns.
      const pane = await w.board();
      const shown = await waitForPane(pane, ['+ BOARD - shop', '| bug  B-1'], 30_000);
      expect(shown.split('\n').find(l => l.startsWith('| bug  B-1'))).toContain('B-1 ^ (pr)');
      await w.reply(gate.id, 'approve');
      await until('B-1 to be done', async () => ((await stateOf(w, 'B-1')) === 'done' ? true : undefined));
      const log = await w.drover('log', 'B-1');
      expect(log.split('\n').filter(l => l.includes('  stage.start  ')).map(l => l.split('  stage.start  ')[1])).toEqual(['build run 1', 'review run 2', 'pr run 3']);
      expect(log.split('\n').filter(l => l.includes('  stage.pass  '))).toHaveLength(3);
      expect(log).not.toMatch(/\b(intake|spec)\b/);

      const refused = await w.cli('ticket', 'add', 'X-1', '--project', 'shop', '--title', 'x', '--flow', 'nope');
      expect(refused.code).toBe(2);
      expect(refused.err).toContain('unknown flow nope; flows: feature, bug');
      expect((await w.json<{ key: string }[]>('ticket', 'list')).map(t => t.key)).toEqual(['B-1']);
    });
  }, 180_000);

  // Budget: the first ticket 60 s, the second's refusal 60 s.
  test('A2: a builder is asked to audit once, answers with a trace, and the stage passes', async () => {
    const w = await world({ overrides: { stages: [{ ...BUILD, self_audit: true }] } });
    await w.run(async () => {
      await w.add('S-1', { build: [write('fixed.txt', 'x\n'), 'pass'] }, { dry: true });
      await until('S-1 to be done', async () => ((await stateOf(w, 'S-1')) === 'done' ? true : undefined));
      const actions = await logged(w, 'S-1');
      expect(count(actions, 'audit.required')).toBe(1);
      expect(count(actions, 'audit.pass')).toBe(1);
      expect(actions.indexOf('audit.required')).toBeLessThan(actions.indexOf('audit.pass'));
      expect(actions.indexOf('audit.pass')).toBeLessThan(actions.indexOf('stage.pass'));
      const trace = JSON.parse(readFileSync(join(w.state, 'tickets', 'S-1', 'traces', '01-build.json'), 'utf8'));
      expect(trace.criteria).toHaveLength(1);
      expect(trace.criteria[0]).toMatchObject({ id: 'AC-1', evidence: [{ kind: 'output', path: 'audit.txt' }] });

      // A builder that reports a pass and does not answer the refusal stays where it is: the stage does not pass without the audit.
      await w.add('S-2', { build: ['pass-unaudited'] }, { dry: true });
      const pane = await until('the pane of S-2\'s builder', async () => (await w.show('S-2')).runs.at(-1)?.paneId ?? undefined);
      await waitForPane(pane, ['drover fake agent: error: '], 60_000); // the refusal it was given, which it leaves unanswered
      const { ticket, runs } = await w.show('S-2');
      expect(ticket).toMatchObject({ state: 'active', stageId: 'build' });
      expect(runs.map(r => [r.stageId, r.state, r.round])).toEqual([['build', 'working', 1]]);
      const second = await w.actions('S-2');
      expect(count(second, 'audit.required')).toBe(1);
      expect(second).not.toContain('audit.pass');
      expect(second).not.toContain('stage.pass');
      expect(existsSync(join(w.state, 'tickets', 'S-2', 'traces'))).toBe(false);
      await w.drover('ticket', 'cancel', 'S-2');
    });
  }, 180_000);

  // Budget: to the stop 90 s, the prune 15 s.
  test('A3: rejected rounds are kept as refs, compared, shown, and pruned; unchanged trees stop the stage', async () => {
    // The check prints a.txt: `one`, then `two`, then `two` again, so the third round is the first whose output repeats.
    const w = await world({ overrides: { stages: [{ ...BUILD, check: { api: 'cat a.txt; test -f ok.txt' } }] } });
    await w.run(async () => {
      const clean = () => expect(git('-C', w.mains.api!, 'status', '--porcelain')).toBe('');
      const kept = () => git('-C', w.mains.api!, 'for-each-ref', '--format=%(refname)', 'refs/drover/').split('\n').filter(Boolean);
      await w.add('S-1', { build: [write('a.txt', 'one\n'), 'pass', write('a.txt', 'two\n'), 'pass', 'pass'] });
      // The third round reports on the tree of the second.
      const stop = await w.whenAsked('S-1', /^build stopped/, 90_000);
      expect(stop.title).toBe('build stopped: no progress');
      clean();
      expect(kept()).toEqual(expect.arrayContaining(['refs/drover/S-1/01-build/1', 'refs/drover/S-1/01-build/2']));
      const diff = await w.drover('ticket', 'diff', 'S-1', '--rounds', '1..2');
      expect(diff.split('\n')[0]).toBe('api: 01-build round 1 -> 01-build round 2');
      expect(diff.split('\n')).toContain('+two');
      expect(diff.split('\n')).toContain('-one');
      expect(await w.drover('ticket', 'diff', 'S-1')).toBe('api: 01-build round 2 -> 01-build round 3\nweb: 01-build round 2 -> 01-build round 3\n'); // the last two: nothing between them
      expect((await w.show('S-1')).runs.map(r => [r.stageId, r.round])).toEqual([['build', 3]]);

      await w.drover('ticket', 'cancel', 'S-1');
      await until('the kept refs of S-1 to be pruned', () => (kept().length === 0 ? true : undefined), 10_000);
      clean();
    });
  }, 180_000);

  // Budget: the limit's park at the round nudge 120 s (the stage's timeout is one minute: the park cannot come before 60 s), the board 30 s, after
  // the clear 60 s for each of the two tickets: 270 s of bounds, and the close. The limit is above their sum, so the body never outlives its world.
  test('A4: a limited agent parks its ticket, holds its kind, asks nothing, and goes on when the hold is cleared', async () => {
    const w = await world({ overrides: { limits: { max_active_tickets: 2, billing: { fake: 'subscription' } }, stages: [{ ...BUILD, timeout: 1 }, TEST] } });
    await w.run(async () => {
      await w.add('S-1', { build: ['limit', 'pass'] }, { dry: true });
      await w.waitForState('S-1', 'limited', 120_000);
      await w.add('S-2', {}, { dry: true }); // behind the hold on its kind: no agent of it starts
      const list = await w.json<{ key: string; state: string; stageId: string | null }[]>('ticket', 'list');
      expect(list.map(t => [t.key, t.state])).toEqual([['S-1', 'limited'], ['S-2', 'queued']]);
      const [run] = (await w.show('S-1')).runs;
      expect(run).toMatchObject({ stageId: 'build', state: 'working', round: 1 });
      expect((await w.drover('limits')).trimEnd().split('\n')).toEqual(['fake limit, reset unknown', `limited: S-1 (run ${run!.id}, fake)`]);
      expect((await w.drover('daemon', 'status')).trimEnd()).toMatch(/^DEGRADED: fake held by a limit\nrunning \(pid \d+\); fake limit, reset unknown$/);

      const pane = await w.board();
      const shown = (await waitForPane(pane, ['+ BOARD - shop', 'S-1 z'], 30_000)).split('\n');
      expect(shown.find(l => l.startsWith('+ BOARD - shop'))).toContain('fake limit');
      expect(shown.some(l => l.includes(' S-1 z'))).toBe(true);
      // Nothing was asked, and S-2 has not moved while the board was read.
      expect(await w.json('inbox')).toEqual({ asks: [], failed: [] });
      expect(await stateOf(w, 'S-2')).toBe('queued');
      expect((await w.show('S-2')).runs).toEqual([]);

      expect(await w.drover('limits', 'clear', 'fake')).toBe('fake limit cleared\n');
      // The same run goes on in its pane, on one line typed there, and passes in the round it was in; S-2 starts.
      await w.whenAsked('S-1', /^test/, 60_000);
      await w.whenAsked('S-2', /^test/, 60_000);
      expect((await w.show('S-1')).runs.map(r => [r.id, r.stageId, r.state, r.round])).toEqual([[run!.id, 'build', 'passed', 1], [expect.any(Number), 'test', 'waiting_gate', 1]]);
      const log = await w.actions('S-1');
      expect(count(log, 'limit.hit')).toBe(1);
      expect(count(log, 'limit.retry')).toBe(1);
      expect(log).not.toContain('stage.stop');
      expect(log).not.toContain('stage.restart');
      expect(count(log, 'stage.start')).toBe(2); // build once, then test
      expect(await w.drover('limits')).toBe('no limit is in effect\n');
    });
  }, 300_000);

  // Budget: per project, to the waiting agent 60 s, the new pane 30 s, to done 60 s: two projects in sequence, 300 s of bounds, so the limit is 360 s: above their sum and the two closes, and the body never outlives its world.
  test('A5: with nothing to resume, an interrupted stage starts a fresh agent as today', async () => {
    // The fake agent records no session, so there is nothing to resume, whether the project resumes (the default; here with the
    // test-mode switch that resumes the real kinds) or says `resume: false`.
    for (const o of [{ env: { DROVER_RESUME_KINDS: 'claude,codex' } }, { overrides: { resume: false } }]) {
      const w = await world({ ...o, overrides: { stages: [BUILD], ...o.overrides } });
      await w.run(async () => {
        // The agent must wait with its ticket active: that is when a running daemon looks at its pane. (One that waits on an ask
        // of its own has its ticket waiting on the human, and its lost pane is found when the answer comes.) The fake's `limit`
        // step prints a line and waits; a pane that is gone cannot be read, so nothing is parked for it.
        await w.add('S-1', { build: ['limit'] }, { dry: true });
        const first = await until('the pane of the builder', async () => {
          const run = (await w.show('S-1')).runs.at(-1);
          return run?.paneId && run.state === 'working' ? run : undefined;
        });
        await waitForPane(first.paneId!, ['drover fake agent: usage limit reached']);
        herdr('pane', 'close', first.paneId!);
        const next = await until('a new run of build in a new pane', async () => {
          const run = (await w.show('S-1')).runs.at(-1)!;
          return run.id !== first.id && run.paneId !== null ? run : undefined;
        }, 30_000);
        expect(next.stageId).toBe('build');
        expect(next.paneId).not.toBe(first.paneId);
        await until('S-1 to be done', async () => ((await stateOf(w, 'S-1')) === 'done' ? true : undefined));
        const log = await logged(w, 'S-1');
        expect(count(log, 'recover.interrupt')).toBe(1);
        expect(count(log, 'recover.restart')).toBe(1);
        expect(log.filter(a => a.startsWith('resume.') || a.startsWith('limit.'))).toEqual([]);
        expect((await w.show('S-1')).runs.map(r => [r.stageId, r.state, r.session])).toEqual([['build', 'interrupted', null], ['build', 'passed', null]]);
      });
    }
  }, 360_000);
});

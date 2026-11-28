import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import './isolate';
import { clearSession, exited, git, herdr, noneLeft, pullHead, readPane, type Server, SERVER_PATTERN, SESSION, skip, startServer, stopServer, timed, waitFor, waitForPane } from './helpers';
import type { StandinPr } from './gh-standin';
import { until, type World, world } from './world';

// Plan 4 end to end on a real herdr server (session drover-test): the review panel, the push and the draft pull request, the watch,
// `drover loop` and `drover review`. Every agent is the fake one, every remote a local bare repository, and `gh` the stand-in.
if (skip) console.log(`skipping the review e2e tests: ${skip}`);

const READER = '---\nagent: fake\ncan: [read_code, comment, reject_stage]\n---\nYou review.\n';
const SCRIBE = '---\nagent: fake\ncan: [read_code, edit_docs, commit]\n---\nYou write the pull request text.\n';
const FILES = { 'personas/critic.md': READER, 'personas/scribe.md': SCRIBE };
const BUILD = { id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' };
const PR = { id: 'pr', owner: 'scribe', prompt: 'prompts/pr.md', gate: 'human' };
/** build, a panel of two that sends back to build, the pr gate, the watch. */
const FLOW = { stages: [BUILD, { id: 'review', owners: ['skeptic', 'critic'], prompt: 'prompts/review.md', on_reject: 'build' }, PR, { id: 'watch', on_reject: 'build' }] };
const REVIEW = { review: { owners: ['skeptic'], brief: 'planner' } };
const write = (file: string, text: string) => ({ write: { file: `WORKTREE:api/${file}`, text } });
const finding = (severity: string, file: string, text: string) => ({ severity, repo: 'api', file, line: 1, text });
const BUILDS = [write('cart.txt', 'one\n'), 'pass', write('cart.txt', 'two\n'), 'pass', write('cart.txt', 'three\n'), 'pass'];
const RAISE = { findings: [finding('raise', 'cart.txt', 'name the cart')] };

/** Every ref of the bare repositories, as git prints them. */
const refs = (w: World, under = ''): string => Object.values(w.bares).map(bare => git('--git-dir', bare, 'for-each-ref', ...(under ? [under] : []))).filter(Boolean).join('\n');
const prsOf = (w: World, repo: string): StandinPr[] => Object.values(w.gh.state().prs).filter(p => p.repo === `acme/${repo}`);
const creates = (w: World, repo: string): string[][] => w.gh.calls().filter(c => c[1] === 'create' && c.includes(`acme/${repo}`));
const stateOf = async (w: World, key: string) => (await w.json<{ key: string; state: string; stageId: string | null }[]>('ticket', 'list')).find(t => t.key === key)?.state;
const openPanes = (): string[] => (JSON.parse(herdr('pane', 'list')).result.panes as { pane_id: string }[]).map(p => p.pane_id);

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

let server: Server | undefined;

describe.skipIf(Boolean(skip))('review, pull requests and loops', () => {
  beforeAll(() => timed('review beforeAll', async () => {
    clearSession();
    server = await startServer();
  }), 60_000);

  afterAll(() => timed('review afterAll', async () => {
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
  }), 90_000);

  // Budget: to the gate 60 s, to watching 30 s, the next poll of the watch 75 s, the second cycle 60 s, the restart 20 s. Each is the bound of its own
  // wait, not what it takes: 245 s of bounds, so the limit is 300 s, above their sum and the close: a body must not outlive its world (PR-N6).
  test('a planted flaw is sent back by the panel without the human, then the ticket reaches a draft pull request and is watched to its merge', async () => {
    const w = await world({ overrides: FLOW, files: FILES, remotes: true });
    await w.run(async () => {
      const before = refs(w);
      await w.add('S-1', { build: BUILDS, '@seat': { skeptic: [{ findings: [finding('blocking', 'cart.txt', 'the cart is wrong')] }, RAISE] } });

      // The panel sent the build back by itself: the first thing the human is asked is the pr gate.
      const gate = await w.whenAsked('S-1', 'pr ready');
      const log = await w.logOf('S-1');
      expect(log.filter(l => l.action === 'stage.reject').map(l => l.actor)).toEqual(['daemon']);
      expect(log.filter(l => l.action === 'ask.raise').map(l => l.reason)).toEqual(['approve: pr ready']);
      expect((await w.show('S-1')).runs.map(r => `${r.stageId} ${r.state}`)).toEqual(['build passed', 'review rejected', 'build passed', 'review passed', 'pr waiting_gate']);
      expect(gate.body).toContain('skeptic: api:cart.txt:1: name the cart');
      expect(gate.body).toContain(`to ${w.bares.api} and open a draft pull request`);
      expect(gate.body).toContain('web: no commits ahead of the main checkout; nothing is pushed and no pull request is opened'); // the ticket changed api only
      expect(gate.body).toContain('Title: S-1:');
      // Nothing left the machine before the approval; the kept round is a ref of the main checkout only.
      expect(refs(w)).toBe(before);
      expect(refs(w, 'refs/heads/feat/')).toBe('');
      expect(git('-C', w.mains.api!, 'for-each-ref', '--format=%(refname)', 'refs/drover/')).toBe('refs/drover/S-1/02-review/1');
      expect(w.gh.calls()).toEqual([]);

      await w.reply(gate.id, 'approve');
      await w.waitForState('S-1', 'watching');
      const api = (await w.show('S-1')).worktrees.find(t => t.repo === 'api')!;
      expect(git('--git-dir', w.bares.api!, 'rev-parse', `refs/heads/${api.branch}`)).toBe(git('-C', api.path, 'rev-parse', 'HEAD'));
      expect(prsOf(w, 'api').map(p => [p.isDraft, p.state, p.headRefName, p.title])).toEqual([[true, 'OPEN', api.branch, 'S-1: E2E S-1']]);
      // The repo the ticket did not change was neither pushed nor given a pull request.
      expect(git('--git-dir', w.bares.web!, 'for-each-ref', 'refs/heads/feat/')).toBe('');
      expect(prsOf(w, 'web')).toEqual([]);
      expect((await w.logOf('S-1')).filter(l => l.action === 'pr.push' || l.action === 'pr.open').map(l => l.reason!.split(' ')[0])).toEqual(['api', 'api']);
      expect(await stateOf(w, 'S-1')).toBe('watching');
      expect(refs(w, 'refs/drover/')).toBe('');

      // The checks of the pushed commit fail: the watch's next poll (once a minute) sends the ticket back to build, with a note.
      const pr = prsOf(w, 'api')[0]!.url;
      const watch = (await w.show('S-1')).runs.at(-1)!;
      w.gh.change(s => { s.prs[pr]!.statusCheckRollup = [{ name: 'unit-tests', status: 'COMPLETED', conclusion: 'FAILURE' }]; });
      const feedback = await until('the feedback of the build that follows the watch', async () => {
        const build = (await w.show('S-1')).runs.find(r => r.stageId === 'build' && r.n > watch.n);
        const file = build && join(w.state, 'tickets', 'S-1', 'feedback', `${String(build.n).padStart(2, '0')}-build.md`);
        return file && existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      }, 90_000);
      expect((await w.show('S-1')).runs.find(r => r.n === watch.n)).toMatchObject({ stageId: 'watch', state: 'rejected' });
      const note = /\S+\/notes\/[^\s.]+\.\w+/.exec(feedback)?.[0];
      expect(note).toBeDefined();
      expect(readFileSync(note!, 'utf8')).toContain('- unit-tests');

      // Round again: the pr gate once more, and a second push of the same branch to the same pull request.
      const again = await w.whenAsked('S-1', 'pr ready');
      expect(again.id).not.toBe(gate.id);
      w.gh.change(s => { s.prs[pr]!.statusCheckRollup = [{ name: 'unit-tests', status: 'COMPLETED', conclusion: 'SUCCESS' }]; }); // as CI would say of the next commit
      await w.reply(again.id, 'approve');
      await w.waitForState('S-1', 'watching');
      expect(git('--git-dir', w.bares.api!, 'rev-parse', `refs/heads/${api.branch}`)).toBe(git('-C', api.path, 'rev-parse', 'HEAD'));
      expect(prsOf(w, 'api')).toHaveLength(1);
      expect(creates(w, 'api')).toHaveLength(1);

      // Merged on GitHub. A daemon that starts polls at once (the minute is its own memory), so it is restarted rather than waited for.
      w.gh.change(s => { for (const p of Object.values(s.prs)) p.state = 'MERGED'; });
      await w.stopDaemon();
      await w.startDaemon();
      await until('S-1 to be done', async () => ((await w.show('S-1')).ticket.state === 'done' ? true : undefined), 60_000);
      await until('the worktrees of S-1 to be removed', async () => ((await w.show('S-1')).worktrees.length === 0 ? true : undefined), 30_000);
      expect(existsSync(api.path)).toBe(false);
      for (const main of Object.values(w.mains)) expect(herdr('worktree', 'list', '--cwd', main)).not.toContain(api.branch);
      // One push per approved gate.
      expect(git('--git-dir', w.bares.api!, 'reflog', 'show', '--format=%H', `refs/heads/${api.branch}`).split('\n')).toHaveLength(2);
      expect((await w.logOf('S-1')).filter(l => l.action === 'pr.push' && l.reason!.startsWith('api ')).length).toBe(2);
      expect(refs(w, 'refs/drover/')).toBe('');
    });
  }, 300_000);

  // Budget: to the gate 60 s, to done 60 s.
  test('a dry run of the same flow pushes nothing and finishes', async () => {
    const w = await world({ overrides: FLOW, files: FILES, remotes: true });
    await w.run(async () => {
      const before = refs(w);
      await w.add('S-1', { build: BUILDS }, { dry: true });
      const gate = await w.whenAsked('S-1', 'pr ready');
      await w.reply(gate.id, 'approve');
      await until('S-1 to be done', async () => ((await stateOf(w, 'S-1')) === 'done' ? true : undefined));
      expect(refs(w)).toBe(before);
      expect(w.gh.state().prs).toEqual({});
      expect((await w.drover('log', 'S-1')).split('\n').filter(l => l.includes('  pr.skip  '))).toEqual([expect.stringContaining('dry run')]);
    });
  }, 180_000);

  // Plan 5, Task 10. Budget: to the gate 60 s, the second panel and its gate 60 s, to done 60 s.
  test('a spec\'s own panel reads the kept spec before its gate: a blocking finding sends it back, a raise is shown at the gate', async () => {
    const SPEC = { id: 'spec', owner: 'planner', prompt: 'prompts/spec.md', gate: 'human', panel: ['comprehension', 'readiness'], panel_prompt: 'prompts/spec-review.md' };
    const w = await world({ overrides: { stages: [SPEC, BUILD] } });
    await w.run(async () => {
      const at = (severity: string, line: number, text: string) => ({ severity, repo: '@stage', file: 'spec.md', line, text });
      // The fake planner writes its own three-line spec.md, both times; readiness blocks the first and raises on the second.
      const own = { write: { file: 'spec.md', text: 'one\ntwo\nthree\n' } };
      const spec = [own, 'pass', own, 'pass'];
      await w.add('S-1', { spec, '@seat': { readiness: [{ findings: [at('blocking', 3, 'no criterion can be checked')] }, { findings: [at('raise', 2, 'say who owns the queue'), at('nit', 99, 'points nowhere')] }] } });
      const gate = await w.whenAsked('S-1', 'spec ready', 120_000);
      expect(gate.body).toContain('Raised by this stage\'s reviewers:\nreadiness: @stage:spec.md:2 say who owns the queue\n');
      const { runs, seats } = await w.show('S-1');
      expect(runs.map(r => [r.stageId, r.state, r.proof])).toEqual([['spec', 'rejected', null], ['spec', 'waiting_gate', 'judged']]);
      expect(seats.map(s => [s.role, s.persona, s.outcome])).toEqual([
        ['reviewer', 'comprehension', 'done'], ['reviewer', 'readiness', 'done'], ['reviewer', 'comprehension', 'done'], ['reviewer', 'readiness', 'done'],
      ]);
      const kept = join(w.state, 'tickets', 'S-1', 'outputs');
      expect(readFileSync(join(kept, '01-spec', 'spec.md'), 'utf8')).toBe('one\ntwo\nthree\n');
      expect(JSON.parse(readFileSync(join(kept, '01-spec', 'findings.readiness.json'), 'utf8'))).toEqual([at('blocking', 3, 'no criterion can be checked')]);
      expect(JSON.parse(readFileSync(join(kept, '02-spec', 'findings.readiness.json'), 'utf8'))).toEqual([at('raise', 2, 'say who owns the queue')]); // the nit at line 99 was dropped
      expect(readFileSync(join(w.state, 'tickets', 'S-1', 'feedback', '02-spec.md'), 'utf8')).toContain(join(kept, '01-spec', 'findings.readiness.json'));
      expect((await w.logOf('S-1')).filter(l => l.action === 'stage.reject').map(l => l.actor)).toEqual(['daemon']);
      await w.reply(gate.id, 'approve');
      await until('S-1 to be done', async () => ((await stateOf(w, 'S-1')) === 'done' ? true : undefined));
      const open = openPanes();
      expect((await w.show('S-1')).seats.map(s => s.paneId).filter(p => p !== null && open.includes(p))).toEqual([]);
    });
  }, 240_000);

  // Budget: to done 90 s.
  test('drover loop --dry runs to its condition, leaves a note and pushes nothing', async () => {
    const w = await world({ remotes: true });
    await w.run(async () => {
      const before = refs(w);
      // The first step is what a fake agent does without a script: it holds whether or not the script is there at the agent's first turn.
      const scripted = w.scriptOnceMade('LOOP-1', { loop: ['pass', write('done.txt', 'x\n'), 'pass'] });
      expect(await w.drover('loop', 'create done.txt', '--until', 'test -f done.txt', '--persona', 'minimalist', '--repo', 'api', '--dry')).toBe('LOOP-1 started: looping on api for at most 10 rounds\n');
      await scripted;
      const note = await w.whenAsked('LOOP-1', /^LOOP-1 finished on branch /, 90_000);
      expect(await stateOf(w, 'LOOP-1')).toBe('done');
      // A one-off's worktree is removed at its end; its branch stays.
      await until('the worktree of LOOP-1 to be removed', async () => ((await w.show('LOOP-1')).worktrees.length === 0 ? true : undefined), 30_000);
      expect((await w.show('LOOP-1')).runs.map(r => [r.stageId, r.state, r.proof, r.round])).toEqual([['loop', 'passed', 'verified', 2]]);
      const inbox = await w.json<{ asks: { ticket: string; type: string; kind: string; title: string; body: string }[] }>('inbox');
      expect(inbox.asks.map(a => [a.ticket, a.type, a.kind])).toEqual([['LOOP-1', 'task', 'note']]);
      const branch = note.title.slice('LOOP-1 finished on branch '.length);
      expect(branch).toMatch(/^feat\/\S+\/LOOP-1-create-done-txt$/);
      expect(git('-C', w.mains.api!, 'show', '--name-only', '--format=', `refs/heads/${branch}`)).toBe('done.txt');
      expect(refs(w)).toBe(before);
      expect(w.gh.calls()).toEqual([]);
    });
  }, 180_000);

  // Budget: to the stop 120 s.
  test('a loop with a fake judge that is never satisfied stops at its rounds with the choice ask', async () => {
    const w = await world({});
    await w.run(async () => {
      const loop = ['pass', write('right.txt', 'second try\n'), 'pass']; // as above: the first step is the fake's default
      const scripted = w.scriptOnceMade('LOOP-1', { loop, '@seat': { skeptic: [{ verdict: { met: false, reasons: 'a', evidence: [] } }, { verdict: { met: false, reasons: 'b', evidence: [] } }] } });
      await w.drover('loop', 'make it right', '--judge', 'skeptic', '--persona', 'minimalist', '--repo', 'api', '--rounds', '2', '--dry');
      await scripted;
      const stop = await w.whenAsked('LOOP-1', /^loop stopped/, 120_000);
      const inbox = await w.json<{ asks: { kind: string; title: string; options: string[] }[]; failed: unknown[] }>('inbox');
      expect(inbox.asks.map(a => ({ kind: a.kind, title: a.title, options: a.options }))).toEqual([{ kind: 'stopped_stage', title: 'loop stopped: rounds used up', options: ['more rounds', 'take over', 'cancel'] }]);
      expect(inbox.failed).toEqual([]);
      const { seats, runs } = await w.show('LOOP-1');
      expect(seats.map(s => [s.role, s.persona, s.outcome, s.round])).toEqual([['judge', 'skeptic', 'done', 1], ['judge', 'skeptic', 'done', 2]]);
      expect(runs.at(-1)!.round).toBe(2);
      const open = openPanes();
      expect(seats.map(s => s.paneId).filter(p => p !== null && open.includes(p))).toEqual([]);
      await w.reply(stop.id, 'cancel');
    });
  }, 180_000);

  // Budget: to the ask about the finding that could not be checked 60 s, to the brief 60 s, to done 30 s, its worktree gone 30 s: 180 s of bounds, the limit above them.
  test('drover review writes a brief whose findings point at real lines, and writes nothing to the pull request', async () => {
    const w = await world({ overrides: REVIEW, remotes: true });
    await w.run(async () => {
      const head = git('--git-dir', w.bares.api!, 'rev-parse', 'refs/pull/1/head');
      theirs(w, 1, head);
      const before = refs(w);
      const scripted = w.scriptOnceMade('api-pr-1', { '@seat': { skeptic: [{ findings: [finding('blocking', 'flaw.txt', 'this is the flaw'), finding('blocking', 'nope.txt', 'no such file')] }] } });
      expect(await w.drover('review', 'https://github.com/acme/api/pull/1')).toBe(`api-pr-1 started: reviewing acme/api#1 at ${head.slice(0, 12)}\n`);
      await scripted;
      // S-M3: the blocking finding that points at no file is not passed over in silence: the human is asked before the panel goes on.
      const unchecked = await w.whenAsked('api-pr-1', 'review: 1 blocking finding(s) could not be checked', 60_000);
      expect(unchecked.body).toContain('skeptic: api:nope.txt:1: no such file in the worktree');
      await w.reply(unchecked.id, 'approve');
      const brief = await w.whenAsked('api-pr-1', 'Review brief: api#1', 60_000);
      // G4: the worktree (drover's own git made it, herdr opened it) is on the branch drover put at the pull request's head.
      const [wt] = (await w.show('api-pr-1')).worktrees;
      expect(git('-C', wt!.path, 'rev-parse', 'HEAD')).toBe(head);
      expect(brief.type).toBe('task');
      expect(brief.body).toContain('api:flaw.txt:1');
      expect(brief.body).not.toContain('nope.txt');
      await w.reply(brief.id, 'pass');
      await until('api-pr-1 to be done', async () => ((await stateOf(w, 'api-pr-1')) === 'done' ? true : undefined), 30_000);
      await until('its worktree to be removed', async () => ((await w.show('api-pr-1')).worktrees.length === 0 && !existsSync(wt!.path) ? true : undefined), 30_000);
      expect(refs(w)).toBe(before);
      expect(Object.keys(w.gh.state().prs)).toEqual(['https://github.com/acme/api/pull/1']);
      expect(w.gh.calls().map(c => c.slice(0, 2).join(' '))).toEqual(['pr view']);
    });
  }, 240_000);

  test('drover review refuses a pull request that changes an agent file', async () => { // C9
    const w = await world({ overrides: REVIEW, remotes: true });
    await w.run(async () => {
      theirs(w, 2, pullHead(w.bares.api!, 2, 'CLAUDE.md'));
      const r = await w.cli('review', 'https://github.com/acme/api/pull/2');
      expect(r.code).toBe(1);
      expect(r.err).toContain('changes files an agent or a shell would load (CLAUDE.md)');
      expect(await w.json('ticket', 'list')).toEqual([]);
      expect(git('-C', w.mains.api!, 'for-each-ref', 'refs/heads/drover/')).toBe('');
    });
  }, 60_000);

  // Budget: to the gate 60 s, to the push 30 s, the restart 20 s, the ask 30 s, to done 60 s: 200 s of bounds, so the limit is 240 s, not the brief's 180 s.
  test('a daemon killed between the push and the pull request repeats nothing after its restart', async () => {
    const w = await world({ overrides: { stages: [BUILD, PR] }, files: FILES, remotes: true, sleepCreateMs: 20_000 });
    await w.run(async () => {
      await w.add('S-1', { build: BUILDS });
      await w.reply((await w.whenAsked('S-1', 'pr ready')).id, 'approve');
      const { branch } = (await w.show('S-1')).worktrees.find(t => t.repo === 'api')!;
      // The branch is on the remote and `gh pr create` has started (it sleeps 20 s): the daemon dies there.
      await until('the pull request of api to be asked for', () => (creates(w, 'api').length ? true : undefined), 30_000);
      const pushed = git('--git-dir', w.bares.api!, 'rev-parse', `refs/heads/${branch}`);
      const stale = await w.killDaemon();
      w.gh.sleepCreate(null); // the next daemon's gh does not sleep
      expect(await w.drover('daemon', 'ensure')).toMatch(/^OK\nrunning \(pid \d+\)\n$/);
      await w.daemonUp(stale);

      const unsure = await w.whenAsked('S-1', 'pr: api: the daemon stopped during a push or a pull request', 30_000);
      expect(unsure.options).toEqual(['go on', 'cancel']);
      await noneLeft('gh-standin.ts'); // the command the dead daemon left was ended, not left to open its pull request
      expect(creates(w, 'api')).toHaveLength(1);
      expect(prsOf(w, 'api')).toEqual([]);
      expect(git('--git-dir', w.bares.api!, 'reflog', 'show', '--format=%H', `refs/heads/${branch}`)).toBe(pushed);

      await w.reply(unsure.id, 'go on');
      await until('S-1 to be done', async () => ((await stateOf(w, 'S-1')) === 'done' ? true : undefined), 60_000);
      expect(prsOf(w, 'api').map(p => [p.isDraft, p.headRefName])).toEqual([[true, branch]]);
      expect(git('--git-dir', w.bares.api!, 'reflog', 'show', '--format=%H', `refs/heads/${branch}`)).toBe(pushed); // one push
      expect((await w.logOf('S-1')).filter(l => l.action === 'pr.push' && l.reason!.startsWith('api ')).length).toBe(1);
    });
  }, 240_000);

  // Budget: to watching 90 s, to the brief 90 s, the board 30 s, the cancels 30 s: 240 s of bounds, so the limit is 300 s: above their sum and the close (PR-N6).
  test('the board shows the watching mark and the review row', async () => {
    const w = await world({ overrides: { ...FLOW, ...REVIEW }, files: FILES, remotes: true });
    await w.run(async () => {
      await w.add('S-1', { build: BUILDS });
      await w.reply((await w.whenAsked('S-1', 'pr ready')).id, 'approve');
      await w.waitForState('S-1', 'watching');
      theirs(w, 3, pullHead(w.bares.api!, 3, 'other.txt'));
      await w.drover('review', 'https://github.com/acme/api/pull/3');
      await w.whenAsked('api-pr-3', 'Review brief: api#3', 90_000);

      const pane = await w.board();
      const shown = await waitForPane(pane, ['+ BOARD - shop', 'S-1 ~', '| Reviews '], 30_000);
      const lines = shown.split('\n');
      expect(lines.some(l => l.includes('S-1 ~'))).toBe(true);
      expect(lines.find(l => l.startsWith('| Reviews '))).toContain('api-pr-3 ^ (read)');
      await w.drover('ticket', 'cancel', 'S-1');
      await w.drover('ticket', 'cancel', 'api-pr-3');
      await waitFor(() => {
        const now = readPane(pane);
        return now.includes('+ BOARD - shop') && !now.includes('S-1') && !now.includes('| Reviews ');
      }, 30_000, 'a frame of the board without the two tickets');
      herdr('pane', 'send-text', pane, 'q');
      await waitFor(() => !readPane(pane).includes('+ BOARD -'), 5000, 'the board to clear its screen');
    });
  }, 300_000);
});

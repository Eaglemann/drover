import { afterEach, expect, test } from 'bun:test';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { loadProject } from '../../src/config/project';
import { openReview, prepareReview } from '../../src/engine/prreview';
import type { MockHerdr } from '../../src/herdr/mock';
import type { PrState } from '../../src/pr/driver';
import { answer, atStage, liveRun, openAsk, ownHome, realSeats, realSupervisor, setup, started, teardown } from './helpers';

afterEach(teardown);

const renames = (herdr: MockHerdr) => herdr.calls.filter(c => c.method === 'renamePane').map(c => c.args[1]);
const index = (herdr: MockHerdr, method: string) => herdr.calls.findIndex(c => c.method === method);
const CLAUDE = '---\nagent: claude\nmodel: opus\ncan: [read_code, edit_code, run_tests]\n---\nSmall.\n';

test('a ticket workspace is created with its label', async () => {
  const { herdr } = await started('S-1');
  expect(herdr.calls.find(c => c.method === 'createWorktree')!.args[2]).toBe('S-1 api');
  expect(herdr.calls.filter(c => c.method === 'createWorktree').map(c => c.args[2])).toEqual(['S-1 api', 'S-1 web']);
});

test('a dry stage run pane is labelled after it is recorded and before anything is typed into it', async () => {
  const { herdr, repo } = await started('S-1');
  const run = liveRun(repo);
  expect(renames(herdr)).toEqual([`S-1 intake ${run.persona}`]);
  expect(herdr.calls.find(c => c.method === 'renamePane')!.args[0]).toBe(run.paneId);
  expect(index(herdr, 'renamePane')).toBeGreaterThan(index(herdr, 'splitPane'));
  expect(index(herdr, 'renamePane')).toBeLessThan(index(herdr, 'runInPane'));
});

test('a run pane is labelled only once its terminal is recorded', async () => {
  const env = await setup();
  const seen: (string | null)[] = [];
  const rename = env.herdr.renamePane.bind(env.herdr);
  env.herdr.renamePane = async (pane, label) => {
    seen.push(env.repo.runsFor('S-1').at(-1)!.terminalId);
    return rename(pane, label);
  };
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  expect(seen).toHaveLength(1);
  expect(seen[0]).not.toBeNull();
});

test('a real agent pane is labelled before its agent starts', async () => {
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md' }] });
  writeFileSync(`${env.projectRoot}/personas/minimalist.md`, CLAUDE);
  const seen: (string | null)[] = [];
  const rename = env.herdr.renamePane.bind(env.herdr);
  env.herdr.renamePane = async (pane, label) => {
    seen.push(env.repo.runsFor('S-1').at(-1)!.terminalId);
    return rename(pane, label);
  };
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  expect(renames(env.herdr)).toEqual(['S-1 build minimalist']);
  expect(seen).toHaveLength(1);
  expect(seen[0]).not.toBeNull(); // its terminal was recorded first
  expect(index(env.herdr, 'renamePane')).toBeLessThan(index(env.herdr, 'startAgent'));
});

test('a real reviewer pane is labelled before its agent starts', async () => {
  const env = await realSeats();
  await env.built();
  expect(env.seatOf('reviewer')).toMatchObject({ state: 'working' });
  expect(renames(env.herdr).some(l => /^S-1 review reviewer skeptic$/.test(String(l)))).toBe(true);
  expect(renames(env.herdr).filter(l => /reviewer/.test(String(l)))).toHaveLength(1);
  const pane = env.seatOf('reviewer').paneId;
  const rename = env.herdr.calls.findIndex(c => c.method === 'renamePane' && c.args[0] === pane && c.args[1] === 'S-1 review reviewer skeptic');
  expect(rename).toBeGreaterThan(-1);
  expect(rename).toBeLessThan(env.herdr.calls.findIndex(c => c.method === 'startAgent' && c.args[0] === pane));
});

test('a real supervisor pane is labelled before its agent starts', async () => {
  ownHome();
  const env = await realSupervisor();
  await env.raise();
  expect(renames(env.herdr)).toContain('S-1 supervisor');
  const pane = env.repo.liveTurns()[0]!.paneId;
  const sup = env.herdr.calls.findIndex(c => c.method === 'renamePane' && c.args[0] === pane && c.args[1] === 'S-1 supervisor');
  expect(sup).toBeGreaterThan(-1);
  expect(sup).toBeLessThan(env.herdr.calls.findIndex(c => c.method === 'startAgent' && c.args[0] === pane));
});

test('a refused rename does not stop the run', async () => {
  const env = await setup();
  env.herdr.failNext('renamePane');
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  expect(env.repo.runsFor('S-1').at(-1)!.state).toBe('working');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'herdr.error')).toMatchObject([{ reason: 'pane.rename: renamePane failed (injected)' }]);
});

test('a review ticket workspace is renamed after herdr opens it, and no other', async () => {
  const env = await setup();
  const file = join(env.projectRoot, 'drover.yaml');
  writeFileSync(file, stringify({ ...parse(readFileSync(file, 'utf8')), review: { owners: ['skeptic'], prompt: 'prompts/review.md', brief: 'planner', brief_prompt: 'prompts/pr.md' } }));
  writeFileSync(`${env.projectRoot}/personas/skeptic.md`, '---\nagent: fake\ncan: [read_code]\n---\nYou review.\n');
  const url = 'https://github.com/acme/api/pull/17';
  const apiMain = loadProject(env.projectRoot).repos.api!;
  env.pr.remotes[apiMain] = 'git@github.com:acme/api.git';
  env.pr.prs[url] = {
    url, number: 17, state: 'open', draft: false, title: 'Add cart', body: 'Adds a cart.', head: 'H1', headRef: 'feat/cart', baseRef: 'main',
    checks: 'none', failing: [], comments: [], additions: 10, deletions: 2, files: ['src/cart.ts'],
  } satisfies PrState;
  const prepared = await prepareReview({ repo: env.repo, pr: env.pr, git: env.git }, url);
  const ticket = await env.engine.op(core => openReview(core, prepared));
  await env.engine.idle();
  const calls = env.herdr.calls.filter(c => c.method === 'renameWorkspace');
  expect(calls.length).toBe(1);
  expect(calls[0]!.args[1]).toBe(`${ticket.key} api`);
  expect(env.herdr.calls.some(c => c.method === 'createWorktree')).toBe(false);
});

const pings = (herdr: MockHerdr) => herdr.calls.filter(c => c.method === 'notify').map(c => c.args);

test('an ask pings with its type and title', async () => {
  const { herdr, repo, engine } = await atStage('S-1', 'spec');
  await engine.agentDone({ runId: liveRun(repo).id }, { status: 'pass', summary: 'ok' });
  await engine.idle();
  const ask = openAsk(repo, 'S-1');
  expect(ask.title).toBe('spec ready');
  expect(pings(herdr)).toContainEqual(['S-1 needs you', `${ask.type}: ${ask.title}`, 'request']);
});

test('a hostile ask title is cleaned and cut to 80 cells', async () => {
  const env = await started('S-1');
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: `\x1b[2J${'x'.repeat(300)}` });
  const body = String(pings(env.herdr).at(-1)![1]);
  expect(body).not.toContain('\x1b');
  expect(Bun.stringWidth(body)).toBe(80);
  expect(body.endsWith('…')).toBe(true);
});

test('the ask body is never sent', async () => {
  const env = await started('S-1');
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?', body: 'SECRET-BODY-TEXT' });
  expect(pings(env.herdr).at(-1)).toEqual(['S-1 needs you', 'question: Which queue?', 'request']);
  expect(pings(env.herdr).some(p => p.join(' ').includes('SECRET-BODY'))).toBe(false);
});

test('a finished ticket pings once', async () => {
  const env = await atStage('S-1', 'pr');
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  await answer(env.engine, env.repo, 'S-1', 'approve');
  expect(env.repo.getTicket('S-1')!.state).toBe('done');
  expect(pings(env.herdr).filter(p => p[0] === 'S-1 done')).toEqual([['S-1 done', null, 'done']]);
});

test('notifications: false sends none, for an ask or for done', async () => {
  const env = await atStage('S-1', 'spec', undefined, { notifications: false });
  await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  await env.engine.idle();
  expect(openAsk(env.repo, 'S-1').title).toBe('spec ready');
  expect(pings(env.herdr)).toEqual([]);
  const last = await atStage('S-2', 'pr', undefined, { notifications: false });
  await last.engine.agentDone({ runId: liveRun(last.repo).id }, { status: 'pass', summary: 'ok' });
  await last.engine.idle();
  await answer(last.engine, last.repo, 'S-2', 'approve');
  expect(last.repo.getTicket('S-2')!.state).toBe('done');
  expect(pings(last.herdr)).toEqual([]);
});

test('a refused notification does not fail the ask', async () => {
  const env = await started('S-1');
  env.herdr.failNext('notify');
  await env.engine.raiseAsk({ runId: liveRun(env.repo).id }, { type: 'question', title: 'Which queue?' });
  await new Promise(r => setTimeout(r, 0));
  expect(openAsk(env.repo, 'S-1').title).toBe('Which queue?');
  expect(env.repo.logFor('S-1').filter(e => e.action === 'herdr.error')).toMatchObject([{ reason: 'notify: notify failed (injected)' }]);
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../../src/engine/engine';
import { runDir } from '../../src/engine/folder';
import { MockHerdr } from '../../src/herdr/mock';
import { openDb } from '../../src/store/db';
import { Repo } from '../../src/store/repo';
import type { StageRun } from '../../src/types';
import { writeTempProject } from './helpers-config';

const dirs: string[] = [];
const herdrs: MockHerdr[] = [];
const savedStateDir = process.env.DROVER_STATE_DIR;

export const clockAt = (t = 0) => ({ t, now() { return this.t; } });

/** Engine on a temp copy of the fixture (top-level drover.yaml keys replaced by `overrides`), project added. */
export async function setup(overrides: Record<string, unknown> = {}) {
  const projectRoot = writeTempProject(overrides);
  const stateDir = mkdtempSync(join(tmpdir(), 'drover-state-'));
  dirs.push(projectRoot, stateDir);
  process.env.DROVER_STATE_DIR = stateDir;
  const herdr = new MockHerdr();
  herdrs.push(herdr);
  const repo = new Repo(openDb(':memory:'));
  const clock = clockAt();
  const engine = new Engine({
    repo, herdr, clock,
    runCheck: async () => { throw new Error('runCheck is not used yet'); },
    fakeAgentCommand: runId => `fake --run ${runId}`,
  });
  await engine.addProject(projectRoot);
  return { engine, herdr, repo, projectRoot, clock };
}

export async function started(key: string, overrides: Record<string, unknown> = {}) {
  const env = await setup(overrides);
  await env.engine.addTicket({ project: 'shop', key, title: `Ticket ${key}`, body: 'Body' });
  await env.engine.startTicket(key);
  return env;
}

/** Start a ticket and pass each earlier stage's run until the ticket is at `stageId`. */
export async function atStage(key: string, stageId: string) {
  const env = await started(key);
  for (let ticket = env.repo.getTicket(key)!; ticket.stageId !== stageId; ticket = env.repo.getTicket(key)!) {
    if (ticket.state !== 'active') throw new Error(`ticket ${key} is ${ticket.state} before reaching ${stageId}`);
    await env.engine.agentDone({ runId: liveRun(env.repo).id }, { status: 'pass', summary: 'ok' });
  }
  return env;
}

export const runDirOf = (run: StageRun): string => runDir(run.ticket, run.n, run.stageId);

export function liveRun(repo: Repo): StageRun {
  const run = repo.liveRuns()[0];
  if (!run) throw new Error('no live run');
  return run;
}

export function teardown(): void {
  for (const h of herdrs.splice(0)) h.cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (savedStateDir === undefined) delete process.env.DROVER_STATE_DIR;
  else process.env.DROVER_STATE_DIR = savedStateDir;
}

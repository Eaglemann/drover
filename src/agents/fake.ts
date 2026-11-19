#!/usr/bin/env bun
/**
 * drover's fake agent: a scripted stand-in for a coding agent, for dry runs and tests. No tokens.
 *
 * Started by the daemon in a plain pane as `DROVER_STATE_DIR=<dir> <bun> fake.ts --run <id>`; everything
 * else (ticket, stage, folders, worktrees) comes from the daemon's `agent.context`. It never gets text
 * from drover: any line on stdin only means "continue with your next step".
 *
 * The script is `<ticket folder>/fake.json`, `Record<stageId, Step[]>`. Each turn (start, then each
 * line on stdin) takes the stage's next step; a missing file or an exhausted list means "pass". How
 * many steps each stage has taken is kept in `fake.state.json` beside it, so a later run of the same
 * stage carries on where the last stopped. A `write` step is followed at once by the next step.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { call } from '../daemon/client';
import type { AskType } from '../types';

export type Step = 'pass' | 'reject'
  | { ask: { type: AskType; title: string; options?: string[] } }
  | { write: { file: string; text: string } };

export interface FakeContext { ticket: string; stageId: string; runDir: string; ticketDir: string; worktrees: { repo: string; path: string }[] }

export interface FakeDeps {
  runId: number;
  call(method: string, params: object): Promise<unknown>;
  lines: AsyncIterable<string> | Iterable<string>;
  print(line: string): void;
}

const WORKTREE = 'WORKTREE:';

const readJson = (file: string): Record<string, any> => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Takes the stage's next step and records that it was taken. */
export function nextStep(ticketDir: string, stageId: string): Step {
  const script = readJson(join(ticketDir, 'fake.json'));
  const stateFile = join(ticketDir, 'fake.state.json');
  const state = readJson(stateFile);
  const n: number = Object.hasOwn(state, stageId) ? state[stageId] : 0;
  writeFileSync(stateFile, JSON.stringify({ ...state, [stageId]: n + 1 }));
  const steps: Step[] = Object.hasOwn(script, stageId) ? script[stageId] : [];
  return steps[n] ?? 'pass';
}

/** `WORKTREE:<repo>/<path>` inside that repo's worktree, anything else inside the run directory. */
function target(ctx: FakeContext, file: string): string {
  let base = ctx.runDir;
  let rel = file;
  if (file.startsWith(WORKTREE)) {
    const [repo = '', ...rest] = file.slice(WORKTREE.length).split('/');
    const wt = ctx.worktrees.find(w => w.repo === repo);
    if (!wt) throw new Error(`cannot write ${file}: no worktree for repo ${repo}`);
    base = wt.path;
    rel = rest.join('/');
  }
  const inside = relative(base, resolve(base, rel));
  if (isAbsolute(rel) || inside === '' || inside.split(sep)[0] === '..' || isAbsolute(inside)) {
    throw new Error(`cannot write ${file}: it is not inside ${base}`);
  }
  return resolve(base, rel);
}

/** Runs one turn; an error is printed and the agent waits for the next line. */
export async function runFake({ runId, call, lines, print }: FakeDeps): Promise<void> {
  let ctx: FakeContext | undefined;
  const done = async (status: 'pass' | 'reject', summary: string) => {
    await call('agent.done', { runId, status, summary });
    print(`done: ${status}`);
  };
  const turn = async () => {
    ctx ??= await call('agent.context', { runId }) as FakeContext;
    for (;;) {
      const step = nextStep(ctx.ticketDir, ctx.stageId);
      if (step === 'pass' || step === 'reject') return done(step, `fake ${step}`);
      if (typeof step === 'object' && step && 'ask' in step) {
        await call('agent.ask', { runId, ...step.ask });
        print(`asked: ${step.ask.title}`);
        return;
      }
      if (typeof step === 'object' && step && 'write' in step) {
        let file: string;
        try {
          file = target(ctx, step.write.file);
        } catch (e) {
          print(`error: ${message(e)}`);
          return done('reject', message(e));
        }
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, step.write.text);
        print(`wrote ${file}`);
        continue;
      }
      throw new Error(`unknown step in fake.json: ${JSON.stringify(step)}`);
    }
  };
  const safeTurn = () => turn().catch(e => print(`error: ${message(e)}`));
  print(`run ${runId}`);
  await safeTurn();
  for await (const _ of lines) await safeTurn();
}

if (import.meta.main) {
  let runId = NaN;
  try {
    runId = Number(parseArgs({ options: { run: { type: 'string' } } }).values.run);
  } catch { /* usage below */ }
  if (!Number.isInteger(runId)) {
    console.error('usage: fake.ts --run <id>');
    process.exit(2);
  }
  await runFake({
    runId,
    call: (method, params) => call(method, params, { autoStart: false }),
    lines: createInterface({ input: process.stdin }),
    print: line => console.log(`drover fake agent: ${line}`),
  });
}

#!/usr/bin/env bun
/**
 * drover's fake agent: a scripted stand-in for a coding agent, for dry runs and tests. No tokens.
 *
 * Started by the daemon in a plain pane as `<bun> fake.ts --run-dir <dir> --ctl <dir>`. It reaches the
 * daemon as every agent does, through the agent channel (channel.ts), never the socket; everything
 * else (ticket, stage, folders, worktrees) comes from the daemon's `context`. It never gets text
 * from drover: any line on stdin only means "continue with your next step".
 *
 * The script is `<ticket folder>/fake.json`, `Record<stageId, Step[]>`. Each turn (start, then each
 * line on stdin) performs the stage's next step; a missing file or an exhausted list means "pass". A
 * step counts as taken only once performed, so a step whose call to the daemon failed is tried again
 * on the next line. How many steps each stage has taken is kept in the folder `fake.state` beside it, one file per stage, supervisor or seat persona, so a
 * later run of the same stage carries on where the last stopped. A `write` step is followed at once
 * by the next step; a write that is refused or fails is reported as a reject. Before a pass of stage
 * `spec` it writes the stage's `scope.json` (`writeScope`) and its `spec.md` (`writeSpec`), before a pass of stage `pr` its `pr.md` (`writePrText`) and the decision records it is asked for (`writeRecords`),
 * before a pass of the `brief` stage of a review (a ticket of kind `review`) its `brief.md` (`writeBrief`), before a pass of the `drift` stage of a drift ticket its `drift.md` (`writeDrift`).
 *
 * A pass the daemon refuses as `audit_required` (a stage with the self-audit on, engine/audit.ts) is answered as the checklist asks:
 * it writes `trace.json` in the run directory unless a `trace` step made one (`writeTrace`) and reports once more. A `trace` step writes
 * `trace.json` with exactly what it holds and is taken like a `write`; `pass-unaudited` reports a pass and does not answer the refusal.
 * `bad_trace` is refused for good, like `not_permitted`: printed, not tried again.
 *
 * A `limit` step (or `{limit: {resets: <ISO time>}}`) prints `usage limit reached` (or `usage limit reached, resets at <ISO time>`): with
 * the prefix every line of it has, that is the fake kind's limit banner (engine/limits.ts `LIMIT_BANNERS`). It then waits for its next
 * line, as an agent stopped on its plan's limit does, and goes on with its next step.
 *
 * Started in a supervisor turn's directory (`sup-<n>`, `supervisor`), it takes its steps from
 * `fake.json["@supervisor"]` instead, one per turn, counted across turns as a stage's are: `propose`
 * sends exactly what it holds, `none` proposes nothing, `hang` does nothing; an exhausted list means
 * `none`. The ask it proposes for is the one its `context` names.
 *
 * Started in a seat's directory (`seat-<n>`, `seat`), it takes its steps from `fake.json["@seat"][<persona>]`,
 * counted per persona across seats: `findings` writes them as `findings.<persona>.json` and reports `done`,
 * `verdict` writes `verdict.json` and reports, `done` only reports, `hang` does nothing, and a `write`
 * (into the seat's directory) is followed at once by the next step. With no step left a reviewer writes
 * no findings (`[]`) and a judge the dry run's verdict (`DRY_VERDICT`), and reports. A keeper seat (its `context` names the `vault`)
 * may also be scripted to write `VAULT:<path>` there and `WORKTREE:<repo>/<path>`; with no step left it only reports. A note the
 * vault's owner has uncommitted (the daemon's list, `<ticket folder>/vault/dirty.json`) it does not write, as its real counterpart cannot.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { type AgentMethod, agentCall } from './channel';
import { seatIdOf, turnIdOf } from '../paths';
import { realNearest } from '../policy/actions';
import type { AskType, Audience } from '../types';

export type Step = 'pass' | 'reject' | 'pass-unaudited' | 'limit' | { limit: { resets: string } }
  | { trace: unknown }
  | { ask: { type: AskType; title: string; options?: string[]; audience?: Audience } }
  | { write: { file: string; text: string } };

export type SupervisorStep = { propose: { answer: string; source: string } } | 'none' | 'hang';

export type SeatStep = { findings: unknown[] } | { verdict: object } | { write: { file: string; text: string } } | 'hang' | 'done';

export interface FakeContext { ticket: string; stageId: string; runDir: string; ticketDir: string; worktrees: { repo: string; path: string }[]; kind?: string; criteria?: string[]; records?: string[] }

export interface FakeDeps {
  call(method: AgentMethod, params: object): Promise<unknown>;
  lines: AsyncIterable<string> | Iterable<string>;
  print(line: string): void;
  supervisor?: boolean; // started in a supervisor turn's directory
  seat?: boolean; // started in a seat's directory
}

const SUPERVISOR = '@supervisor';
const SEAT = '@seat';
const DRY_VERDICT = { met: true, reasons: 'dry run', evidence: [{ output: 'dry run' }] };

const WORKTREE = 'WORKTREE:';
const VAULT = 'VAULT:';
const CALL_TIMEOUT_MS = 30_000;

const readJson = (file: string): Record<string, any> => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Where the steps taken under `key` are counted: a file of its own per key, so two agents of a ticket (a panel's seats) never write the same one. */
const counter = (ticketDir: string, key: string): string => join(ticketDir, 'fake.state', encodeURIComponent(key));

/** How many steps were taken under `key` (a stage's id, `@supervisor`, `@seat/<persona>`). */
export function stepsTaken(ticketDir: string, key: string): number {
  const file = counter(ticketDir, key);
  return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
}

/** The stage's next step, not yet taken. */
export function peekStep(ticketDir: string, stageId: string): Step {
  const script = readJson(join(ticketDir, 'fake.json'));
  const steps: Step[] = Object.hasOwn(script, stageId) ? script[stageId] : [];
  return steps[stepsTaken(ticketDir, stageId)] ?? 'pass';
}

/** Records that the stage's next step has been performed: the count is written whole to a new file and renamed into place, so no reader sees half of it. */
export function takeStep(ticketDir: string, stageId: string): void {
  const file = counter(ticketDir, stageId);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, String(stepsTaken(ticketDir, stageId) + 1));
  renameSync(tmp, file);
}

/** `WORKTREE:<repo>/<path>` inside that repo's worktree, `VAULT:<path>` inside the vault a keeper seat's context names, anything else inside the run directory, symlinks followed. */
function target(ctx: Pick<FakeContext, 'runDir' | 'worktrees'> & { vault?: string; dirty?: string[] }, file: string): string {
  let base = ctx.runDir;
  let rel = file;
  if (file.startsWith(VAULT)) {
    if (ctx.vault === undefined) throw new Error(`cannot write ${file}: this agent has no vault`);
    base = ctx.vault;
    rel = file.slice(VAULT.length);
    if (ctx.dirty?.includes(relative(base, resolve(base, rel)))) throw new Error(`cannot write ${file}: its owner has uncommitted changes there`);
  } else if (file.startsWith(WORKTREE)) {
    const [repo = '', ...rest] = file.slice(WORKTREE.length).split('/');
    const wt = ctx.worktrees.find(w => w.repo === repo);
    if (!wt) throw new Error(`cannot write ${file}: no worktree for repo ${repo}`);
    base = wt.path;
    rel = rest.join('/');
  }
  const outside = (from: string, to: string) => {
    const inside = relative(from, to);
    return inside === '' || inside.split(sep)[0] === '..' || isAbsolute(inside);
  };
  const path = resolve(base, rel);
  let real = '';
  try {
    real = realNearest(path);
  } catch { /* a loop of symlinks: refused below */ }
  if (isAbsolute(rel) || outside(base, path) || !real || outside(realpathSync(base), real)) {
    throw new Error(`cannot write ${file}: it is not inside ${base}`);
  }
  return path;
}

/**
 * What `target` takes for a seat, which writes in its own directory only. A keeper seat (its context names a `vault`) may also be
 * scripted to write there, and in a worktree of the list the daemon wrote (`WORKTREE:`): what its real counterpart's sandbox
 * refuses, and the daemon's look at the worktrees after the seat is there to see. `dirtyFile`: the daemon's list of the notes the
 * vault's owner has uncommitted, which a keeper does not write: nothing the daemon does afterwards could tell that it had.
 */
function within(dir: string, vault?: string, worktreesFile?: string, dirtyFile?: string): Pick<FakeContext, 'runDir' | 'worktrees'> & { vault?: string; dirty?: string[] } {
  const listed = vault === undefined || worktreesFile === undefined || !existsSync(worktreesFile) ? [] : readFileSync(worktreesFile, 'utf8').split('\n').filter(Boolean);
  const dirty = vault === undefined || dirtyFile === undefined || !existsSync(dirtyFile) ? [] : JSON.parse(readFileSync(dirtyFile, 'utf8')) as string[];
  return { runDir: dir, vault, dirty, worktrees: listed.map(line => ({ repo: line.slice(0, line.indexOf(':')), path: line.slice(line.indexOf(':') + 1) })) };
}

/** The spec stage's scope, unless a `write` step made one: the whole of each worktree, no important change. */
function writeScope(ctx: FakeContext): void {
  const file = join(ctx.runDir, 'scope.json');
  if (existsSync(file)) return;
  writeFileSync(file, JSON.stringify({ fence: Object.fromEntries(ctx.worktrees.map(w => [w.repo, ['.']])), important: [] }));
}

/** The spec stage's `spec.md`, unless a `write` step made one: a fixed text. A spec stage with a panel is refused its pass without the file (engine/stage-panel.ts). */
function writeSpec(ctx: FakeContext): void {
  const file = join(ctx.runDir, 'spec.md');
  if (!existsSync(file)) writeFileSync(file, '# Spec\n\nA dry run\'s spec: nothing is specified.\n');
}

/** The pr stage's pull request text, unless a `write` step made one. */
function writePrText(ctx: FakeContext): void {
  const file = join(ctx.runDir, 'pr.md');
  if (!existsSync(file)) writeFileSync(file, 'fake pull request text');
}

/**
 * The decision records a pr run is asked for (engine/records.ts): in each repo the context names (`records`), unless a record of the
 * ticket is there already, `docs/decisions/<today's date>-<key>.md` with the ticket key and each reason the ticket's approved scope
 * (`scope.json` in the ticket folder) holds for an approved important change of that repo.
 */
function writeRecords(ctx: FakeContext): void {
  for (const name of ctx.records ?? []) {
    const dir = join(ctx.worktrees.find(w => w.repo === name)!.path, 'docs', 'decisions');
    if (existsSync(dir) && readdirSync(dir).some(f => f.includes(ctx.ticket))) continue;
    const important: { repo: string; approved?: string; reason?: string }[] = JSON.parse(readFileSync(join(ctx.ticketDir, 'scope.json'), 'utf8')).important;
    const reasons = important.filter(i => i.repo === name && i.approved && i.reason !== undefined).map(i => `- ${i.reason}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${new Date().toISOString().slice(0, 10)}-${ctx.ticket}.md`), [`Ticket ${ctx.ticket}. A dry run's record of the important changes approved in this repo.`, ...reasons, ''].join('\n'));
  }
}

/** The brief of a review of someone else's pull request, unless a `write` step made one. */
function writeBrief(ctx: FakeContext): void {
  const file = join(ctx.runDir, 'brief.md');
  if (!existsSync(file)) writeFileSync(file, 'fake brief');
}

/** The report of a drift ticket, unless a `write` step made one: nothing differs, per worktree. */
function writeDrift(ctx: FakeContext): void {
  const file = join(ctx.runDir, 'drift.md');
  if (!existsSync(file)) writeFileSync(file, ctx.worktrees.map(w => `## ${w.repo}: ARCHITECTURE.md\nNo drift detected\n`).join('\n'));
}

/** The self-audit's trace, unless a `trace` step made one: each approved criterion (`AC-1` when there is no list) with one saved output, `audit.txt`, which it writes too. */
function writeTrace(ctx: FakeContext): void {
  const file = join(ctx.runDir, 'trace.json');
  if (existsSync(file)) return;
  writeFileSync(join(ctx.runDir, 'audit.txt'), 'fake audit');
  const ids = ctx.criteria?.length ? ctx.criteria : ['AC-1'];
  writeFileSync(file, JSON.stringify({ criteria: ids.map(id => ({ id, evidence: [{ kind: 'output', path: 'audit.txt' }] })) }));
}

/** A `trace` step: `trace.json` in the run directory with exactly `value`; returns its path. */
function writeGiven(ctx: FakeContext, value: unknown): string {
  const file = join(ctx.runDir, 'trace.json');
  writeFileSync(file, JSON.stringify(value));
  return file;
}

/** Runs one turn; an error is printed and the agent waits for the next line. */
export async function runFake({ call, lines, print, supervisor, seat }: FakeDeps): Promise<void> {
  let ctx: FakeContext | undefined;
  const propose = async () => {
    const { askId, ticketDir } = await call('context', {}) as { askId: number; ticketDir: string };
    const step = peekStep(ticketDir, SUPERVISOR) as Step | SupervisorStep;
    if (step === 'hang') print('hanging');
    else if (typeof step === 'object' && step && 'propose' in step) {
      await call('propose', { askId, ...step.propose });
      print(`proposed: ${step.propose.answer}`);
    } else if (step === 'none' || step === 'pass') {
      await call('propose', { askId, none: true });
      print('no proposal');
    } else throw new Error(`unknown step in fake.json: ${JSON.stringify(step)}`);
    takeStep(ticketDir, SUPERVISOR);
  };
  const review = async () => {
    const { role, persona, seatDir, ticketDir, vault, worktreesFile } = await call('context', {}) as { role: 'reviewer' | 'judge' | 'keeper'; persona: string; seatDir: string; ticketDir: string; vault?: string; worktreesFile?: string };
    const key = `${SEAT}/${persona}`;
    /** Writes `value` as `name` in the seat's directory, when given, counts the step, and reports: the daemon closes the seat's pane while it carries `done` out, so nothing after the call may be needed. */
    const report = async (name?: string, value?: unknown) => {
      if (name !== undefined) writeFileSync(join(seatDir, name), JSON.stringify(value));
      takeStep(ticketDir, key);
      await call('done', { summary: 'fake done' });
      print('done');
    };
    for (;;) {
      const all = readJson(join(ticketDir, 'fake.json'));
      const mine: SeatStep[] = Object.hasOwn(all, SEAT) && Object.hasOwn(all[SEAT], persona) ? all[SEAT][persona] : [];
      const step = mine[stepsTaken(ticketDir, key)];
      if (step === 'hang') {
        print('hanging');
        takeStep(ticketDir, key);
      } else if (step === undefined) await (role === 'keeper' ? report() : role === 'judge' ? report('verdict.json', DRY_VERDICT) : report(`findings.${persona}.json`, []));
      else if (step === 'done') await report();
      else if (typeof step === 'object' && step && 'findings' in step) await report(`findings.${persona}.json`, step.findings);
      else if (typeof step === 'object' && step && 'verdict' in step) await report('verdict.json', step.verdict);
      else if (typeof step === 'object' && step && 'write' in step) {
        try {
          const file = target(within(seatDir, role === 'keeper' ? vault : undefined, worktreesFile, join(ticketDir, 'vault', 'dirty.json')), step.write.file);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, step.write.text);
          print(`wrote ${file}`);
        } catch (e) {
          print(`error: ${message(e)}`);
        }
        takeStep(ticketDir, key);
        continue;
      } else throw new Error(`unknown step in fake.json: ${JSON.stringify(step)}`);
      return;
    }
  };
  const done = async (status: 'pass' | 'reject', summary: string, audited = true): Promise<void> => {
    try {
      await call('done', { status, summary });
    } catch (e) {
      const { code } = e as { code?: string };
      // Asked to audit itself first: it writes its trace and reports once more; a refusal of that report is not answered again.
      if (code === 'audit_required' && audited && ctx) {
        writeTrace(ctx);
        return done(status, summary, false);
      }
      // Refused for good (a reject from a persona without `reject_stage`, a trace that does not hold): trying again would never end.
      if (code !== 'not_permitted' && code !== 'bad_trace') throw e;
      return print(`error: ${message(e)}`);
    }
    print(`done: ${status}`);
  };
  const turn = async () => {
    ctx ??= await call('context', {}) as FakeContext;
    const { ticketDir, stageId } = ctx;
    for (;;) {
      const step = peekStep(ticketDir, stageId);
      if (step === 'pass' || step === 'reject') {
        if (step === 'pass' && stageId === 'spec') writeScope(ctx);
        if (step === 'pass' && stageId === 'spec') writeSpec(ctx);
        if (step === 'pass' && stageId === 'pr') writePrText(ctx);
        if (step === 'pass' && stageId === 'pr') writeRecords(ctx);
        if (step === 'pass' && stageId === 'brief' && ctx.kind === 'review') writeBrief(ctx);
        if (step === 'pass' && stageId === 'drift' && ctx.kind === 'drift') writeDrift(ctx);
        await done(step, `fake ${step}`);
      } else if (step === 'pass-unaudited') {
        await done('pass', 'fake pass', false);
      } else if (typeof step === 'object' && step && 'trace' in step) {
        print(`wrote ${writeGiven(ctx, step.trace)}`);
        takeStep(ticketDir, stageId);
        continue;
      } else if (step === 'limit' || (typeof step === 'object' && step && 'limit' in step)) {
        print(step === 'limit' ? 'usage limit reached' : `usage limit reached, resets at ${step.limit.resets}`); // the banner; its next line means the limit is over
      } else if (typeof step === 'object' && step && 'ask' in step) {
        await call('ask', step.ask);
        print(`asked: ${step.ask.title}`);
      } else if (typeof step === 'object' && step && 'write' in step) {
        try {
          const file = target(ctx, step.write.file);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, step.write.text);
          print(`wrote ${file}`);
        } catch (e) {
          print(`error: ${message(e)}`);
          await done('reject', message(e));
          takeStep(ticketDir, stageId);
          return;
        }
        takeStep(ticketDir, stageId);
        continue;
      } else {
        throw new Error(`unknown step in fake.json: ${JSON.stringify(step)}`);
      }
      takeStep(ticketDir, stageId);
      return;
    }
  };
  const safeTurn = () => (supervisor ? propose() : seat ? review() : turn()).catch(e => print(`error: ${message(e)}`));
  print('started');
  // Taken before the first turn: a line that arrives while it waits for the daemon is not lost.
  const rest = Symbol.asyncIterator in lines ? lines[Symbol.asyncIterator]() : lines[Symbol.iterator]();
  await safeTurn();
  while (!(await rest.next()).done) await safeTurn();
}

if (import.meta.main) {
  let dirs: { 'run-dir'?: string; ctl?: string } = {};
  try {
    dirs = parseArgs({ options: { 'run-dir': { type: 'string' }, ctl: { type: 'string' } } }).values;
  } catch { /* usage below */ }
  const { 'run-dir': runDir, ctl } = dirs;
  if (!runDir || !ctl) {
    console.error('usage: fake.ts --run-dir <dir> --ctl <dir>');
    process.exit(2);
  }
  await runFake({
    call: (method, params) => agentCall(runDir, ctl, method, params, CALL_TIMEOUT_MS),
    lines: createInterface({ input: process.stdin }),
    print: line => console.log(`drover fake agent: ${line}`),
    supervisor: turnIdOf(runDir) !== null,
    seat: seatIdOf(runDir) !== null,
  });
}

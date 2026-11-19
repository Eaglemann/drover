/**
 * What happens between a reported pass and the stage passing. For now the spec stage's scope
 * (section 12): read and checked when its agent reports a pass, kept as checked, shown at its gate
 * and approved with it; and the PR gate's list of the ticket's approved important changes.
 */
import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ticketDir } from '../paths';
import { importantText, MAX_SCOPE, parseScope, readApproved, type Scope, scopeText, writeApproved } from '../policy/scope';
import type { Stage, StageRun, Ticket } from '../types';
import { EngineError } from './errors';
import { keepFile, readKept, readRegular, runPath } from './folder';

/** The scope as checked at the run's pass, kept where no agent can write: in the ticket folder under the run directory's name. */
const heldFile = (ticket: Ticket, run: StageRun): string =>
  join(ticketDir(ticket.key), 'scopes', `${basename(runPath(ticket.key, run.n, run.stageId))}.json`);

/**
 * The scope the spec stage's agent wrote in its run directory. The agent wrote it, so it is read only
 * as a regular file (no link followed, no FIFO waited on) of at most 256 KiB, and every refusal is a
 * fixed text (`bad_scope`) that carries nothing the file holds or points at.
 */
export function readSpecScope(ticket: Ticket, run: StageRun): Scope {
  const file = join(runPath(ticket.key, run.n, run.stageId), 'scope.json');
  let there: unknown;
  try {
    there = lstatSync(file, { throwIfNoEntry: false });
  } catch {
    there = true; // anything but its absence is a bad file
  }
  if (!there) throw new EngineError('bad_scope', 'the spec stage must write scope.json in its run directory');
  const text = readRegular(file, MAX_SCOPE);
  if (text === null) throw new EngineError('bad_scope', `scope.json in the run directory must be a regular file of at most ${MAX_SCOPE / 1024} KiB`);
  const config = ticket.config!;
  return parseScope(text, { repos: Object.keys(config.repos), categories: Object.keys(config.askFirst) });
}

/** Keeps the scope as checked at the pass: what the gate shows and approves, whatever the run directory holds later. */
export function holdSpec(ticket: Ticket, run: StageRun, scope: Scope): void {
  keepFile(heldFile(ticket, run), `${JSON.stringify(scope)}\n`);
}

function held(ticket: Ticket, run: StageRun): Scope {
  const text = readKept(heldFile(ticket, run));
  if (text === undefined) throw new Error(`no scope was kept for run ${run.id} of ${ticket.key}`);
  return JSON.parse(text);
}

/**
 * The spec run passes: its kept scope becomes the ticket's. Approved at a gate, each important change
 * is approved with it; without a gate none is, and every ask-first edit still asks.
 */
export function approveSpec(ticket: Ticket, run: StageRun, gated: boolean): void {
  const scope = held(ticket, run);
  writeApproved(ticket.key, gated ? { ...scope, important: scope.important.map(i => ({ ...i, approved: 'spec' })) } : scope);
}

/** The body of a stage's gate ask: the spec gate shows the scope first, the PR gate the ticket's approved important changes. */
export function gateBody(ticket: Ticket, run: StageRun, stage: Stage, summary: string): string {
  if (stage.id === 'spec') return `${scopeText(held(ticket, run))}\n\n${summary}`;
  if (stage.id === 'pr') return `${importantText((readApproved(ticket.key)?.important ?? []).filter(i => i.approved))}\n\n${summary}`;
  return summary;
}

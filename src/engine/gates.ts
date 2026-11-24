/**
 * What happens between a reported pass and the stage passing. For now the spec stage's scope
 * (section 12): read and checked when its agent reports a pass and kept as checked; what the ticket
 * keeps from before is frozen with it when its gate is raised, shown there and approved with it; and
 * the PR gate's list of the ticket's approved important changes.
 */
import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ticketDir } from '../paths';
import {
  type Approved, importantText, keptOf, keptText, MAX_SCOPE, merge, newChanges, oneFileEach, parseScope, readApproved, type Scope, scopeText, union,
  writeApproved,
} from '../policy/scope';
import type { Repo } from '../store/repo';
import type { Stage, StageRun, Ticket } from '../types';
import { EngineError } from './errors';
import { keepFile, ownDir, readKept, readRegular, runPath } from './folder';
import { SUMMARY_HEADING } from './heading';
import { raiseText } from './panel';
import { prText } from './pr';
import { recordsLine } from './records';
import { touchedText } from './reject-notes';
import { gateRulesLine } from './rules';
import { stageRaised } from './stage-panel';
import { orderedWorktrees } from './worktrees';

/** What a spec pass keeps: its own scope, and, once its gate is raised, what the ticket keeps of the scope approved before it. */
interface Held { scope: Scope; kept: Approved | null }

/** The kept scope of a spec run, where no agent can write: in the ticket folder under the run directory's name. */
const heldFile = (ticket: Ticket, run: StageRun): string =>
  join(ticketDir(ticket.key), 'scopes', `${basename(runPath(ticket.key, run.n, run.stageId))}.json`);

const UNREADABLE = `scope.json in the run directory must be a regular file of at most ${MAX_SCOPE / 1024} KiB`;

/**
 * The scope the spec stage's agent wrote in its run directory. The agent wrote it, so it is read only
 * from the run's own directory (not one put in its place) as a regular file (no link followed, no
 * FIFO waited on) of at most 256 KiB, and every refusal is a fixed text (`bad_scope`) that carries
 * nothing the file holds or points at. Its repos are the ticket's worktrees, after intake.
 */
export function readSpecScope(repo: Repo, ticket: Ticket, run: StageRun): Scope {
  const dir = runPath(ticket.key, run.n, run.stageId);
  if (!ownDir(dir)) throw new EngineError('bad_scope', UNREADABLE);
  const file = join(dir, 'scope.json');
  let there: unknown;
  try {
    there = lstatSync(file, { throwIfNoEntry: false });
  } catch {
    there = true; // anything but its absence is a bad file
  }
  if (!there) throw new EngineError('bad_scope', 'the spec stage must write scope.json in its run directory');
  const text = readRegular(file, MAX_SCOPE);
  if (text === null) throw new EngineError('bad_scope', UNREADABLE);
  const worktrees = Object.fromEntries(orderedWorktrees(repo, ticket).map(w => [w.repo, w.path]));
  return parseScope(text, { worktrees, askFirst: ticket.config!.askFirst });
}

/** Keeps the scope as checked at the pass: what the gate shows and approves, whatever the run directory holds later. */
export function holdSpec(ticket: Ticket, run: StageRun, scope: Scope): void {
  keep(ticket, run, { scope, kept: null });
}

const keep = (ticket: Ticket, run: StageRun, h: Held): void => keepFile(heldFile(ticket, run), `${JSON.stringify(h)}\n`);

/** Whether the spec run has its kept scope; a store from before scopes were kept, or a lost file, has none. */
export const scopeKept = (ticket: Ticket, run: StageRun): boolean => readKept(heldFile(ticket, run)) !== undefined;

function held(ticket: Ticket, run: StageRun): Held {
  const text = readKept(heldFile(ticket, run));
  if (text === undefined) throw new Error(`no scope was kept for run ${run.id} of ${ticket.key}`);
  const v = JSON.parse(text);
  const h: Held = 'scope' in v ? v : { scope: v, kept: null }; // from the first version: the scope alone
  return { scope: { ...h.scope, important: oneFileEach(h.scope.important) }, kept: h.kept && { ...h.kept, important: oneFileEach(h.kept.important) } };
}

/**
 * Freezes, with the spec's kept scope, what the ticket keeps of its approved scope now (`keptOf`):
 * everything approved before the gate is raised, after the stage's checks, and the new spec's
 * important changes it already keeps are dropped from its own list, so each is shown once.
 */
function freezeKept(ticket: Ticket, run: StageRun): Held {
  const kept = keptOf(readApproved(ticket.key));
  const h: Held = { scope: newChanges(held(ticket, run).scope, kept), kept };
  keep(ticket, run, h);
  return h;
}

/**
 * The spec run passes: its kept scope, merged with what it keeps, becomes the ticket's. Approved at a
 * gate, its own important changes are approved with it; without a gate none is, and every ask-first
 * edit still asks. It only adds: whatever the ticket's scope holds by now (an approval given since
 * the gate was raised included) is kept too, so no human's approval is lost. `reason`: the human's, given with the gate's approval.
 */
export function approveSpec(ticket: Ticket, run: StageRun, gated: boolean, reason?: string): void {
  const h = held(ticket, run);
  writeApproved(ticket.key, merge(h.scope, union(h.kept, keptOf(readApproved(ticket.key))), gated, reason));
}

/**
 * The body of a stage's gate ask: drover's own text, then the agent's summary under SUMMARY_HEADING.
 * The spec gate shows the scope first and what is kept from before, frozen now (`freezeKept`); the
 * PR gate every important change approved in the ticket, then what the review panel raised (`raiseText`,
 * panel.ts), then what would be pushed where and the pull request's title and body, as kept at the report (`prText`). After the important
 * changes the PR gate names the ticket's decision records (`recordsLine`, records.ts), and any gate says what became of the repo's dependency linter, in its own run or in the latest run before it that has a record (`gateRulesLine`, rules.ts) and which of the human's anchored reject notes are on files
 * touched since (`touchedText`, reject-notes.ts). A stage with a panel of its own shows what that panel raised (`stageRaised`, stage-panel.ts).
 */
export function gateBody(repo: Repo, ticket: Ticket, run: StageRun, stage: Stage, summary: string): string {
  const parts: string[] = [];
  if (stage.id === 'spec') {
    const h = freezeKept(ticket, run);
    parts.push(scopeText(h.scope));
    if (h.kept) parts.push(keptText(h.kept));
  }
  const raised = stageRaised(ticket, run); // what the stage's own panel raised, after the scope (stage-panel.ts)
  if (raised !== null) parts.push(raised);
  if (stage.id === 'pr') parts.push(importantText((readApproved(ticket.key)?.important ?? []).filter(i => i.approved)));
  const records = recordsLine(ticket, run);
  if (records !== null) parts.push(records);
  const rules = gateRulesLine(repo, ticket, run);
  if (rules !== null) parts.push(rules);
  const touched = touchedText(ticket, run);
  if (touched !== null) parts.push(touched);
  if (stage.id === 'pr') parts.push(...[raiseText(repo, ticket)].filter(Boolean), prText(ticket, run, repo.prsFor(ticket.key)));
  parts.push(`${SUMMARY_HEADING}\n${summary}`);
  return parts.join('\n\n');
}

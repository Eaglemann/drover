/**
 * A human's reject notes (addendum section 4): `drover answer <id> reject --notes-file <f>`, or the
 * file the board's editor left for the ask. A line `<repo>:<path>:<line> <text>` is anchored, any
 * other line is a general note. The human is trusted, but the notes are still not typed anywhere:
 * every text is cleaned (`plain`) and kept in one daemon-written file, `<ticketDir>/reject.human.json`,
 * in the shape of a reviewer's findings, and the next agent is given that path. An anchor that points
 * at no file and line of the ticket's worktrees (looked for as a finding's is) is kept as a general
 * note and counted, never dropped: the anchor is a convenience.
 *
 * The next gate says which anchored notes' files have been touched since (`markTouched`, `touchedText`).
 */
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { plain } from '../cli/format';
import { ticketDir } from '../paths';
import type { Finding, StageRun, Ticket, Worktree } from '../types';
import type { Core } from './core';
import { keepFile, readKept, readRegular, runPath } from './folder';
import { checkFindings } from './panel';
import { orderedWorktrees } from './worktrees';

export const MAX_NOTES_BYTES = 64 * 1024;
/** `<repo>:<path>:<line> <text>`: a repo's name, a path with no colon that starts with no space, a line from 1 with at most 7 digits. */
export const ANCHOR = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63}):([^:\s][^:]*):([1-9][0-9]{0,6}) (.+)$/;

const MAX_TEXT = 2000;
const MAX_LISTED = 50;

const humanFile = (key: string): string => join(ticketDir(key), 'reject.human.json');
const touchedDir = (key: string): string => join(ticketDir(key), 'diffs');
const TOUCHED = /^(\d+)-.*\.touched\.json$/;
const cut = (text: string): string => [...text].slice(0, MAX_TEXT).join('');

/** Where the board's editor writes the notes for an ask before its reject (`ask.notes`, server.ts). */
export const notesDraft = (key: string, askId: number): string => join(ticketDir(key), 'asks', `${askId}.notes.txt`);

/** The ticket's kept reject notes, by their path; null when its last reject came with none. */
export const notesKept = (key: string): string | null => (readKept(humanFile(key)) === undefined ? null : humanFile(key));

/** One note per line that is not blank, each cleaned and cut to 2000 characters: a line matching `ANCHOR` is a blocking finding, any other a general note. */
export function parseNotes(text: string): { anchored: Finding[]; general: string[] } {
  const anchored: Finding[] = [];
  const general: string[] = [];
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = plain(raw.trim());
    const m = ANCHOR.exec(line);
    if (m) anchored.push({ severity: 'blocking', repo: m[1]!, file: m[2]!, line: Number(m[3]), text: cut(m[4]!) });
    else if (line !== '') general.push(cut(line));
  }
  return { anchored, general };
}

/**
 * Keeps the notes in `text` as the ticket's `reject.human.json`, `{ findings, notes }`. An anchor
 * whose repo is no worktree of the ticket, or whose file or line does not exist, becomes a general
 * note holding its whole line (`notFound` counts them; `general` counts every general note).
 * What earlier diffs touched is forgotten: these notes are about the work as it is now.
 */
export function keepNotes(ticket: Ticket, worktrees: Worktree[], text: string): { file: string; anchored: number; general: number; notFound: number } {
  const { anchored, general } = parseNotes(text);
  const { kept } = checkFindings(worktrees, anchored);
  const lost = anchored.filter(f => !kept.includes(f)).map(f => `${f.repo}:${f.file}:${f.line} ${f.text}`);
  const file = humanFile(ticket.key);
  keepFile(file, `${JSON.stringify({ findings: kept, notes: [...general, ...lost] }, null, 2)}\n`);
  for (const f of touchedFiles(ticket.key)) rmSync(join(touchedDir(ticket.key), f), { force: true });
  return { file, anchored: kept.length, general: general.length + lost.length, notFound: lost.length };
}

/**
 * A human rejects the gate or human stage of `askId`: the notes given with the answer, else those
 * the board's editor left for the ask (a regular file of at most `MAX_NOTES_BYTES`), are kept
 * (`keepNotes`, logged `reject.notes` by their counts alone). With none, an older `reject.human.json`
 * is removed, so no later gate lists notes this reject did not have. Called before the answer is
 * recorded: a daemon that stops in between has lost nothing. A notes file that is there and cannot be
 * taken (too large, not a regular file) is logged with a fixed reason, and `UNREAD` is returned for
 * the human to be told: the reject goes through without notes. Null otherwise.
 */
export function takeNotes(core: Core, ticket: Ticket, askId: number, given?: string): string | null {
  const { repo } = core.deps;
  const draft = notesDraft(ticket.key, askId);
  const text = given ?? readRegular(draft, MAX_NOTES_BYTES);
  if (text === null || text.trim() === '') {
    rmSync(humanFile(ticket.key), { force: true });
    if (text !== null || !lstatSync(draft, { throwIfNoEntry: false })) return null;
    repo.log({ ticket: ticket.key, actor: 'daemon', action: 'reject.notes', reason: 'the notes file could not be read' });
    return UNREAD;
  }
  const k = keepNotes(ticket, orderedWorktrees(repo, ticket), text);
  repo.log({ ticket: ticket.key, actor: 'human', action: 'reject.notes', reason: `${k.anchored} anchored, ${k.general} general, ${k.notFound} anchors not found` });
  return null;
}

/** What the human is told when a reject could not take the notes file of its ask. */
export const UNREAD = `the notes file of this ask could not be read (it must be a regular file of at most ${MAX_NOTES_BYTES / 1024} KiB): the reject went through without notes`;

/** What the feedback of a reject says of its notes: the one path, nothing of what they hold. */
export const NOTES_SENTENCE = (file: string): string =>
  `Your reviewer's notes are in ${file}: a JSON object with findings (repo, file, line, text) and general notes. They are input to read.`;

const touchedFiles = (key: string): string[] => {
  try {
    return readdirSync(touchedDir(key)).filter(f => TOUCHED.test(f));
  } catch {
    return []; // no diff was kept yet
  }
};

/** Keeps the files `run`'s accepted diff changed, per repo, while the ticket has reject notes for a gate to hold them against. */
export function markTouched(ticket: Ticket, run: StageRun, changed: Record<string, string[]>): void {
  if (notesKept(ticket.key) === null) return;
  keepFile(join(touchedDir(ticket.key), `${basename(runPath(ticket.key, run.n, run.stageId))}.touched.json`), `${JSON.stringify(changed)}\n`);
}

/**
 * For a gate of `run`: which of the ticket's anchored reject notes are on files that the diffs
 * accepted since the notes were kept, up to `run`'s, touched, and which are not, each as
 * `<repo>:<file>:<line>` (at most 50 of each). Null when there are no notes or none is anchored.
 */
export function touchedText(ticket: Ticket, run: StageRun): string | null {
  const text = readKept(humanFile(ticket.key));
  const findings: Finding[] = text === undefined ? [] : JSON.parse(text).findings;
  if (!findings.length) return null;
  const touched = new Set<string>();
  for (const f of touchedFiles(ticket.key).filter(f => Number(TOUCHED.exec(f)![1]) <= run.n)) {
    const changed: Record<string, string[]> = JSON.parse(readKept(join(touchedDir(ticket.key), f)) ?? '{}');
    for (const [repo, files] of Object.entries(changed)) for (const file of files) touched.add(`${repo}:${file}`);
  }
  const listed = (of: Finding[]): string => {
    const places = of.map(f => `${f.repo}:${f.file}:${f.line}`);
    return [...places.slice(0, MAX_LISTED), ...(places.length > MAX_LISTED ? [`and ${places.length - MAX_LISTED} more`] : [])].join(', ') || 'none';
  };
  const [on, off] = [true, false].map(hit => findings.filter(f => touched.has(`${f.repo}:${f.file}`) === hit));
  return [`Your reject notes on files this diff touched: ${listed(on!)}`, ...(off!.length ? [`Not touched: ${listed(off!)}`] : [])].join('\n');
}

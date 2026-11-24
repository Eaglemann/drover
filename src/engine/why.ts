/**
 * The reason on an approval (addendum section 7): one cleaned line a human gives with `approve`, kept on the ask. Approving a grant, a
 * diff finding, a budget or the restore of a reverted vault write needs one; a gate takes one or none. It is the human's own text and is still never typed into a pane: it
 * reaches an agent only inside a file the daemon writes.
 */
import { plain } from '../cli/format';
import type { Ask, AskKind } from '../types';

export const WHY_KINDS: AskKind[] = ['grant', 'diff', 'budget'];
export const MAX_WHY = 300;
export const WHY_REQUIRED = 'This approval needs your reason: drover answer <ask-id> approve --why "<one line>". It is kept with the approval.';
export const BAD_WHY = `a reason is one line of 1 to ${MAX_WHY} characters, and goes with approve on an approve ask`;

/** The reason as it is kept: well formed (a lone surrogate is U+FFFD: what is stored is what was checked), line breaks and runs of white space one space, nothing `plain` would replace, trimmed; null when empty or over `MAX_WHY` characters. */
export function cleanWhy(text: string): string | null {
  const line = plain(text.toWellFormed().replace(/\s+/g, ' ')).trim();
  return line === '' || [...line].length > MAX_WHY ? null : line;
}

/** Whether `answer` to `ask` must come with a reason: approving one of `WHY_KINDS`, or a `vault` ask that restores a write drover reverted (the one with a subject). */
export const needsWhy = (ask: Pick<Ask, 'type' | 'kind' | 'subject'>, answer: string): boolean =>
  ask.type === 'approve' && answer === 'approve' && (WHY_KINDS.includes(ask.kind) || (ask.kind === 'vault' && ask.subject !== null));

import { lstatSync, mkdirSync, rmdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { seatDir, ticketDir, turnDir } from '../paths';
import { agentFile } from '../policy/never';
import { policyFor, seatPolicy, supervisorPolicy } from '../policy/run-policy';
import type { Seat, StageRun, SupervisorRun, Ticket } from '../types';
import type { Core } from './core';
import { ownDir, runPath } from './folder';
import { CC_WRITES, ccWritesHere, type GitReader } from './git';
import { watchedFiles } from './watched';
import { orderedWorktrees } from './worktrees';

const LOOK_MS = 30_000;
/**
 * Claude Code's own protected paths in its working directory that are on the agent and config list. On
 * Linux its sandbox holds a write denial on a missing file by putting an empty read-only file there
 * while a command runs, and one stays behind when a session is killed (its sandboxing page, "0-byte
 * read-only files"). Such a file loads nothing.
 */
const PLACEHOLDERS = ['.claude/settings.json', '.claude/settings.local.json', '.claude/scheduled_tasks.json', '.mcp.json'];
const placeholder = (wt: string, rel: string, platform: string): boolean => {
  if (platform === 'darwin' || !PLACEHOLDERS.includes(rel)) return false;
  const st = lstatSync(join(wt, rel), { throwIfNoEntry: false });
  return st?.isFile() === true && st.size === 0 && (st.mode & 0o222) === 0;
};

export { CC_WRITES }; // Claude Code's own record of what it wrote, which its process (not sandboxed) keeps in its working directory during a session

/**
 * Removes `CC_WRITES` from the worktree at `path` (of the repository whose main checkout is `main`)
 * when no agent's pane is open there: before a launch's first file check, and after the stage's pane
 * is gone, before its commit. (While a pane may be open, every snapshot leaves it out instead:
 * git.ts.) Only a regular file, or a folder of its own with all it holds (a link in it is removed as a
 * link, never followed), in a `.claude` folder of the worktree's own (`ccWritesHere`), and only when
 * none of `trees` holds that path (a human committed it, or it was there when the stage started):
 * anything else stays, and the diff check and the launch's file check judge it as before. Never
 * committed. A `.claude` folder that holds nothing more after it is removed with it.
 */
export async function dropCcWrites(git: GitReader, main: string, path: string, trees: (string | null | undefined)[], ctl: { signal?: AbortSignal; until?: number } = {}): Promise<void> {
  const at = join(path, CC_WRITES);
  if (!ownDir(path) || !ccWritesHere(path)) return;
  const gitDir = await git.gitDir(main, path);
  if (gitDir === null) return;
  for (const tree of trees) if (!tree || (await git.holds({ path, gitDir, ...ctl }, tree, [CC_WRITES]))?.length !== 0) return;
  try {
    // Again, right before the removal: the folders may have been swapped for links while git was asked.
    if (!ownDir(path) || !ccWritesHere(path)) return;
    rmSync(at, { recursive: true });
    rmdirSync(dirname(at)); // and `.claude` when that left it empty: an empty folder git ignores is still listed as new
  } catch { /* gone meanwhile, or `.claude` holds more */ }
}

/**
 * Why no real agent may start in the ticket's worktrees as they are: the agent and config files (the
 * policy's list: `CLAUDE.md`, `AGENTS.md`, `.claude/**`, `.codex/**`, `.mcp.json`, hook managers'
 * files, the files a new pane's shell reads, and the rest) that differ from the last commit of the
 * worktree's branch, as `<repo>:<path>`, or that a worktree could not be read. For a Codex agent also
 * any `.codex` or `.agents` folder, committed or not: Codex loads from it settings, hooks and command
 * rules that run outside its sandbox. Empty when nothing stands in the way. `run` is a stage run, or
 * a supervisor turn or a seat (each judged by its own policy, `supervisorPolicy`, `seatPolicy`).
 *
 * An agent's program loads these files when it starts, some as instructions and some as settings or
 * as commands it runs outside its sandbox. A committed one is the repository's own, or went through a
 * stage's diff check, where only a human's approval lets it into a commit. One that is not committed
 * was written since: by a stage that was rejected or stopped (no diff check), by a shell command the
 * hook did not see through, or by `setup`. Files git ignores count: they are never committed, and are
 * loaded all the same. Not counted on Linux: an empty read-only file at one of `PLACEHOLDERS`.
 * `look` names its index file, so that the diff pane's look and a launch's look of one run never share one.
 */
export async function agentFileDrift(core: Core, ticket: Ticket, run: StageRun | SupervisorRun | Seat, platform: string = process.platform, look: 'launch' | 'diff' = 'launch'): Promise<string[]> {
  const { repo, git } = core.deps;
  const policy = 'stageId' in run ? policyFor(core.deps, ticket, run, false) : 'role' in run ? seatPolicy(repo, ticket, run) : supervisorPolicy(repo, ticket, run);
  // Its index files are named after the caller's own directory, so no two looks share one.
  const own = 'stageId' in run ? basename(runPath(ticket.key, run.n, run.stageId)) : basename('role' in run ? seatDir(ticket.key, run.id) : turnDir(ticket.key, run.id));
  const seen = await watchedFiles(policy, [], { until: Date.now() + LOOK_MS });
  const watched = 'files' in seen ? seen.files : null;
  const found: string[] = [];
  for (const wt of orderedWorktrees(repo, ticket)) {
    const unread = (): number => found.push(`${wt.repo}: the worktree could not be looked through`);
    const main = ticket.config!.repos[wt.repo]!;
    const gitDir = await git.gitDir(main, wt.path);
    const co = gitDir === null ? null : { path: wt.path, gitDir, until: Date.now() + LOOK_MS };
    const head = co && (await git.facts(co))?.head;
    if (!co || !head || !watched) {
      unread();
      continue;
    }
    const index = join(ticketDir(ticket.key), 'diffs', `${own}.${wt.repo}.${look}.index`);
    mkdirSync(dirname(index), { recursive: true });
    const shot = await git.snapshot(co, index, { keepLock: true }); // a look: a lock is the run's own snapshots' to clear (git.ts `stage`)
    rmSync(index, { force: true });
    const changes = shot && await git.changes(co, head, shot.tree);
    // What git ignores is in no tree: of the agent and config files found on disk, those it ignores.
    const kept = Object.keys(watched[wt.path] ?? {}).filter(agentFile);
    const ignored = kept.length ? await git.ignored(wt.path, kept, main) : [];
    if (!changes || !ignored) {
      unread();
      continue;
    }
    const names = [...changes.flatMap(c => [c.path, ...(c.from === undefined ? [] : [c.from])]).filter(agentFile), ...ignored].filter(rel => !placeholder(wt.path, rel, platform));
    if (policy.agent === 'codex') {
      const folders = new Set(kept.flatMap(rel => rel.split('/').flatMap((part, k, all) => (part === '.codex' || part === '.agents' ? [all.slice(0, k + 1).join('/')] : []))));
      for (const top of ['.codex', '.agents']) if (lstatSync(join(wt.path, top), { throwIfNoEntry: false })) folders.add(top);
      names.push(...[...folders].map(f => `${f}/ (Codex would load this folder)`));
    }
    found.push(...[...new Set(names)].map(rel => `${wt.repo}:${rel}`));
  }
  return found;
}

/** What `agentFileDrift` found, as the error a launch fails with; the human reads it in the ticket's `failed` ask. `retry`: false for a supervisor turn or a seat, which the human does not retry. */
export function driftError(drift: string[], retry = true): Error {
  return new Error(`agent or config files differ from the last commit of the ticket's branch, and an agent started now would load them: ${drift.slice(0, 20).join(', ')}`
    + `${drift.length > 20 ? `, and ${drift.length - 20} more` : ''}. Revert them, or commit them on that branch yourself${retry ? ', then retry' : ''}`);
}

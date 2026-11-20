/**
 * The judge's worker thread: reads a tool call as actions and judges them with the one policy
 * function. It gets everything as data (the policy of the run, the tool call) and touches no store;
 * the daemon waits for it only up to a deadline (judge.ts), so nothing a tool call holds can stop
 * the daemon. Every file-system call on a path the agent gave (its working directory, its
 * transcript) is made here too, and so is the search for the worktrees' secret files (secrets.ts),
 * which this thread keeps between calls.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { type Action, actionsOf, inside, real } from '../policy/actions';
import { evaluate, evaluateAll, type RunPolicy, type Verdict } from '../policy/evaluate';
import { type Found, secretsOf } from './secrets';

/** A secret file of a worktree, and whether git ignores it there. */
export interface SecretFile { path: string; ignored: boolean }
export interface Job {
  agent: 'claude' | 'codex'; tool: string; input: unknown; cwd: unknown;
  policy: RunPolicy; // without `secretFiles`, and `cwd` the default: both filled here
  owner: string; // the ticket's folder: whose secret files are kept
  known: { version: string; files: SecretFile[] } | null; // what the daemon knows of them, from an earlier `need`
  transcript?: { path: unknown; under: string }; // the transcript the hook input names, and the agent's session folder it must lie in
}
/**
 * `need`: the secret files changed (or are not known to the daemon yet); it asks git which are
 * ignored and sends the job again. `transcript`: the real path of the named transcript when it is a
 * regular file under the session folder, else null.
 */
export type Reply = { verdict: Verdict; uses: string[]; transcript: string | null } | { need: Found };

/** A hook request is a file the agent can write by hand: only a regular file (no link, no FIFO) under `under` counts. */
function transcriptOf(t: Job['transcript']): string | null {
  if (!t || typeof t.path !== 'string' || !isAbsolute(t.path) || t.path.length > 4096) return null;
  try {
    const root = realpathSync(t.under);
    if (!lstatSync(t.path).isFile()) return null;
    const file = realpathSync(t.path);
    return file !== root && inside(root, file) ? file : null;
  } catch {
    return null; // not there
  }
}

export function judge(job: Job): Reply {
  const found = secretsOf(job.owner, job.policy);
  if (found.groups !== null && job.known?.version !== found.version) return { need: found };
  const cwd = typeof job.cwd === 'string' && isAbsolute(job.cwd) ? real(job.cwd) : job.policy.cwd;
  const policy: RunPolicy = { ...job.policy, cwd, secretFiles: found.groups === null ? null : job.known!.files };
  const actions: Action[] = actionsOf(job.agent, job.tool, job.input, job.cwd as string);
  const verdict = evaluateAll(policy, actions);
  // Every grant the call used, not only the first: each is spent.
  const uses = verdict.decision === 'allow' && verdict.uses !== undefined
    ? [...new Set(actions.map(a => evaluate(policy, a)).flatMap(v => (v.decision === 'allow' && v.uses !== undefined ? [v.uses] : [])))] : [];
  return { verdict, uses, transcript: transcriptOf(job.transcript) };
}

parentPort?.on('message', (job: Job) => parentPort!.postMessage(judge(job)));

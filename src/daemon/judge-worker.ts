/**
 * The judge's worker thread: reads a tool call as actions and judges them with the one policy
 * function. It gets everything as data (the policy of the run, the tool call) and touches no store;
 * the daemon waits for it only up to a deadline (judge.ts), so nothing a tool call holds can stop
 * the daemon. It also finds the worktrees' secret files (secrets.ts), which it keeps between calls.
 */
import { parentPort } from 'node:worker_threads';
import { type Action, actionsOf } from '../policy/actions';
import { evaluate, evaluateAll, type RunPolicy, type Verdict } from '../policy/evaluate';
import { type Found, secretsOf } from './secrets';

/** A secret file of a worktree, and whether git ignores it there. */
export interface SecretFile { path: string; ignored: boolean }
export interface Job {
  agent: 'claude' | 'codex'; tool: string; input: unknown; cwd: unknown;
  policy: RunPolicy; // without `secretFiles`: filled here
  owner: string; // the ticket's folder: whose secret files are kept
  known: { version: string; files: SecretFile[] } | null; // what the daemon knows of them, from an earlier `need`
}
/** `need`: the secret files changed (or are not known to the daemon yet); it asks git which are ignored and sends the job again. */
export type Reply = { verdict: Verdict; uses: string[] } | { need: Found };

export function judge(job: Job): Reply {
  const found = secretsOf(job.owner, job.policy);
  if (found.groups !== null && job.known?.version !== found.version) return { need: found };
  // The cast goes once `RunPolicy.secretFiles` is `{ path, ignored }[] | null` (the policy change in progress).
  const secretFiles = (found.groups === null ? null : job.known!.files) as unknown as RunPolicy['secretFiles'];
  const policy: RunPolicy = { ...job.policy, secretFiles };
  const actions: Action[] = actionsOf(job.agent, job.tool, job.input, job.cwd as string);
  const verdict = evaluateAll(policy, actions);
  // Every grant the call used, not only the first: each is spent.
  const uses = verdict.decision === 'allow' && verdict.uses !== undefined
    ? [...new Set(actions.map(a => evaluate(policy, a)).flatMap(v => (v.decision === 'allow' && v.uses !== undefined ? [v.uses] : [])))] : [];
  return { verdict, uses };
}

parentPort?.on('message', (job: Job) => parentPort!.postMessage(judge(job)));

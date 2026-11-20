/**
 * The hook Claude Code and Codex call before a tool runs (`PreToolUse`) and when they would ask for
 * a permission (`PermissionRequest`): `bun hook.ts <claude|codex> <runDir> <ctl>`, started through
 * the run's hook command (`hookArgv`, `hookScript` in channel.ts), which fixes all three arguments,
 * the working directory and an empty environment.
 *
 * It runs outside the agent's sandbox with the user's full access, so it does nothing but this: read
 * one JSON object from stdin (bounded in size and time), hand it to the daemon as one request of the
 * run's channel, wait for the answer (bounded), print the decision in the shape the agent expects and
 * exit. The answer counts only when it carries the digest of exactly the request written here
 * (`agentCall`, bound): a request swapped in the agent-writable `.rpc` gets its allow for nothing. It judges nothing itself, reads no key, starts no daemon. Whatever goes wrong is a denial:
 * in the event's own shape with exit 0 when the event is known, else on stderr with exit 2, which
 * both agents take as a denial of either event.
 */
import { writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { RpcError } from '../daemon/protocol';
import { agentCall, channelOk } from './channel';

const MAX_INPUT = 3 * 1024 * 1024; // the request stays under the channel's 4 MiB
const INPUT_MS = 2000;
/** From start to the printed decision; the agents give a hook 15 s. The daemon decides no call that waited longer (daemon/agents.ts). */
export const HOOK_LIMIT_MS = 8000;
const MAX_MESSAGE = 4000;

type Event = 'PreToolUse' | 'PermissionRequest';
export type Decision = { decision: 'allow' } | { decision: 'deny'; message: string };

export const failed = (why: string): string => `drover: the policy check could not be made (${why}); the action is denied.`;

/** What the agent reads on stdout as the decision on `event`; '' when it expects nothing (Codex continues on no output). */
export function output(agent: string, event: Event, d: Decision): string {
  if (event === 'PermissionRequest') {
    const decision = d.decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: d.message };
    return JSON.stringify({ hookSpecificOutput: { hookEventName: event, decision } });
  }
  if (d.decision === 'allow') return agent === 'codex' ? '' : JSON.stringify({ hookSpecificOutput: { hookEventName: event, permissionDecision: 'allow' } });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: d.message } });
}

/** All of stdin as text; 'large' over MAX_INPUT, 'slow' when it has not ended within `ms`. */
async function readInput(ms: number): Promise<string | 'large' | 'slow'> {
  const reader = Bun.stdin.stream().getReader();
  const late = new Promise<'slow'>(r => setTimeout(() => r('slow'), ms));
  const chunks: Uint8Array[] = [];
  for (let size = 0; ;) {
    const next = await Promise.race([reader.read(), late]);
    if (next === 'slow') return 'slow';
    if (next.done) return Buffer.concat(chunks).toString('utf8');
    size += next.value.length;
    if (size > MAX_INPUT) return 'large';
    chunks.push(next.value);
  }
}

async function main(): Promise<never> {
  const started = Date.now();
  const { DROVER_TEST, DROVER_HOOK_LIMIT_MS } = process.env;
  // A test may shorten the wait, never lengthen it.
  const limit = DROVER_TEST === '1' && Number(DROVER_HOOK_LIMIT_MS) > 0 ? Math.min(HOOK_LIMIT_MS, Number(DROVER_HOOK_LIMIT_MS)) : HOOK_LIMIT_MS;
  const [agent, runDir, ctl] = process.argv.slice(2);
  const end = (text: string, code: number, err = ''): never => {
    if (err) writeSync(2, `${err}\n`);
    if (text) writeSync(1, `${text}\n`);
    process.exit(code);
  };

  const input = await readInput(Math.min(INPUT_MS, limit));
  let payload: unknown = null;
  let why = input === 'slow' ? 'no input arrived' : input === 'large' ? 'the input is over 3 MiB' : '';
  if (!why) {
    try {
      payload = JSON.parse(input);
    } catch {
      why = 'the input is not JSON';
    }
  }
  const name = typeof payload === 'object' && payload !== null ? (payload as { hook_event_name?: unknown }).hook_event_name : undefined;
  const event: Event | null = name === 'PreToolUse' || name === 'PermissionRequest' ? name : null;
  if (!event) return end('', 2, failed(why || 'the input names no hook event drover knows'));
  const deny = (reason: string): never => end(output(agent ?? '', event, { decision: 'deny', message: failed(reason) }), 0);
  if ((agent !== 'claude' && agent !== 'codex') || !runDir || !isAbsolute(runDir) || !ctl || !isAbsolute(ctl)) return deny('the hook was started with bad arguments');
  // The run directory is the agent's to change, and this process is outside its sandbox: a request is
  // written only into a `.rpc` that is a directory of its own there, never through a link put in its place.
  if (!channelOk(runDir)) return deny('the request to the drover daemon failed');

  let answer: unknown;
  try {
    answer = await agentCall(runDir, ctl, 'hook', { agent, payload }, Math.max(0, limit - (Date.now() - started)), true);
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    // An error answer is the daemon's own (it allows nothing): its code is said, whatever digest it carries.
    const daemon = typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) && e instanceof RpcError;
    return deny(code === 'timeout' ? 'no answer from the drover daemon'
      : code === 'unbound' ? 'the answer is not for the request that was sent'
      : daemon ? `the drover daemon answered with an error: ${code}` : 'the request to the drover daemon failed');
  }
  const d = (typeof answer === 'object' && answer !== null ? answer : {}) as { decision?: unknown; message?: unknown };
  if (d.decision === 'allow') return end(output(agent, event, { decision: 'allow' }), 0);
  if (d.decision !== 'deny' || typeof d.message !== 'string') return deny('the answer could not be read');
  return end(output(agent, event, { decision: 'deny', message: d.message.slice(0, MAX_MESSAGE) }), 0);
}

if (import.meta.main) {
  await main().catch(() => {
    writeSync(2, `${failed('the hook failed')}\n`);
    process.exit(2);
  });
}

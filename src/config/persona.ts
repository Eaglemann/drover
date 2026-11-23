import { parse } from 'yaml';
import type { AgentKind, Persona, Power } from '../types';

export class ConfigError extends Error {
  constructor(message: string, public problems: string[] = [message]) {
    super(message);
    this.name = 'ConfigError';
  }
}

const AGENTS: AgentKind[] = ['claude', 'codex', 'opencode', 'cursor', 'fake'];
const POWERS: Power[] = ['read_code', 'edit_code', 'edit_docs', 'write_vault', 'run_tests',
  'commit', 'comment', 'reject_stage', 'nudge_agent', 'restart_agent', 'pause_ticket'];
/** What a supervisor persona may hold: it reads, and acts on the agents and the ticket it watches, never on files. */
export const SUPERVISOR_POWERS: Power[] = ['read_code', 'nudge_agent', 'restart_agent', 'pause_ticket'];
/** What a persona that only reads may hold: a Codex, OpenCode or Cursor persona, a panel reviewer, a judge. */
export const READ_ONLY: Power[] = ['read_code', 'comment', 'reject_stage'];
/** What the persona that keeps the vault may hold: it writes there and nowhere else. */
const VAULT_POWERS: Power[] = ['write_vault', 'read_code', 'comment'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']; // `claude --effort`
/**
 * Codex runs a hook command through the account's shell with `-c` (launch.ts), and the smoke suite has
 * shown drover's hook reached that way with nothing of the worktree read first (C8). No Codex agent
 * that edits has run under drover yet, so a Codex persona may hold read-only powers only until one has.
 */
const CODEX_MAY_WRITE = false;

export function parsePersona(name: string, text: string): Persona {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text);
  if (!m) throw new ConfigError(`persona ${name}: missing front matter`);
  let fm: Record<string, unknown> | null;
  try { fm = parse(m[1]!) as Record<string, unknown> | null; }
  catch (e) { throw new ConfigError(`persona ${name}: invalid front matter: ${(e as Error).message}`); }
  if (!fm || typeof fm !== 'object') throw new ConfigError(`persona ${name}: front matter is not a mapping`);
  const agent = fm.agent as AgentKind;
  if (!AGENTS.includes(agent)) throw new ConfigError(`persona ${name}: unknown agent ${JSON.stringify(fm.agent)}`);
  const can = fm.can;
  if (!Array.isArray(can)) throw new ConfigError(`persona ${name}: can must be a list`);
  const unknown = can.filter(p => !POWERS.includes(p));
  if (unknown.length) throw new ConfigError(`persona ${name}: unknown power ${unknown.join(', ')}`);
  if ((agent === 'opencode' || agent === 'cursor' || (agent === 'codex' && !CODEX_MAY_WRITE)) && can.some(p => !READ_ONLY.includes(p))) {
    throw new ConfigError(`persona ${name}: ${agent} may only hold read_code, comment, reject_stage`);
  }
  if (can.includes('write_vault') && can.some(p => !VAULT_POWERS.includes(p))) throw new ConfigError(`persona ${name}: write_vault goes with read_code and comment only`);
  if (agent === 'claude' && fm.effort !== undefined && !EFFORTS.includes(String(fm.effort))) {
    throw new ConfigError(`persona ${name}: effort for claude must be one of ${EFFORTS.join(', ')}`);
  }
  return {
    name, agent,
    model: fm.model === undefined ? undefined : String(fm.model),
    effort: fm.effort === undefined ? undefined : String(fm.effort),
    can: can as Power[],
    prompt: (m[2] ?? '').trim(),
  };
}

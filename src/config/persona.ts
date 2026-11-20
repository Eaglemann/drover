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
const READ_ONLY: Power[] = ['read_code', 'comment', 'reject_stage'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']; // `claude --effort`
/**
 * Codex runs a hook command through the user's shell (`$SHELL -lc`, by its source; its documentation
 * does not say), in an environment no real session has shown yet. Until the smoke suite shows that
 * drover's hook is reached there with nothing of the worktree read first, a Codex persona may hold
 * read-only powers only. Set to true once shown (task-15-report.md, smoke checklist).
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

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import type { ProjectConfig, Stage } from '../types';
import { ConfigError, parsePersona } from './persona';

export { ConfigError, parsePersona };

const TOP_KEYS = ['name', 'repos', 'branch', 'limits', 'setup', 'never_auto', 'ask_first', 'supervisor',
  'stages', 'review', 'vault'];
const STAGE_KEYS = ['id', 'owner', 'owners', 'prompt', 'instructions', 'script', 'check', 'goal', 'judge',
  'gate', 'on_reject', 'max_attempts', 'timeout'];

const DEFAULT_ASK_FIRST: Record<string, string[]> = {
  data_model: ['**/migrations/**', '**/schema.*', '**/models/**', '**/entities/**'],
  dependencies: ['**/package.json', '**/Cargo.toml', '**/go.mod', '**/pyproject.toml'],
  contracts: ['**/openapi.*', '**/*.proto', '**/contracts/**'],
  infra: ['.github/**', '**/Dockerfile*', '**/infra/**', '**/auth/**'],
  architecture: ['ARCHITECTURE.md', 'docs/decisions/**', '.dependency-cruiser.*', '.importlinter'],
};

type Raw = Record<string, any>;

const isPosInt = (v: unknown): boolean => Number.isInteger(v) && (v as number) > 0;
const isStrList = (v: unknown): boolean => Array.isArray(v) && v.every(x => typeof x === 'string');
const has = (o: object, k: unknown): boolean => typeof k === 'string' && Object.hasOwn(o, k);

function expand(p: string, root: string): string {
  if (p === '~' || p.startsWith('~/')) return join(process.env.HOME ?? homedir(), p.slice(1));
  return isAbsolute(p) ? p : resolve(root, p);
}

export function loadProject(rootArg: string): ProjectConfig {
  const root = resolve(rootArg);
  const problems: string[] = [];
  const file = join(root, 'drover.yaml');
  if (!existsSync(file)) throw new ConfigError(`${file} not found`);
  let raw: Raw;
  try { raw = parse(readFileSync(file, 'utf8')) as Raw; }
  catch (e) { throw new ConfigError(`${file}: ${(e as Error).message}`); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${file}: not a mapping`);

  for (const k of Object.keys(raw)) if (!TOP_KEYS.includes(k)) problems.push(`unknown key: ${k}`);
  if (typeof raw.name !== 'string' || !raw.name) problems.push('name is required');

  const repos: Record<string, string> = {};
  if (!raw.repos || typeof raw.repos !== 'object' || !Object.keys(raw.repos).length) {
    problems.push('repos must name at least one repo');
  } else {
    for (const [name, p] of Object.entries(raw.repos)) {
      const abs = expand(String(p), root);
      repos[name] = abs;
      if (!existsSync(abs) || !statSync(abs).isDirectory()) problems.push(`repo ${name}: ${abs} does not exist`);
    }
  }

  if (raw.limits !== undefined && (typeof raw.limits !== 'object' || raw.limits === null || Array.isArray(raw.limits))) {
    problems.push('limits must be a mapping');
  } else {
    for (const k of ['max_active_tickets', 'max_agents', 'tokens_per_ticket']) {
      const v = raw.limits?.[k];
      if (v !== undefined && !isPosInt(v)) problems.push(`limits.${k} must be a positive integer`);
    }
  }
  if (raw.never_auto !== undefined && !isStrList(raw.never_auto)) problems.push('never_auto must be a list of strings');
  if (raw.ask_first !== undefined) {
    const a = raw.ask_first;
    if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.values(a).every(isStrList)) {
      problems.push('ask_first must map each category to a list of strings');
    }
  }

  const personas: ProjectConfig['personas'] = Object.create(null);
  const dir = join(root, 'personas');
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter(f => f.endsWith('.md')).sort()) {
      const name = f.slice(0, -3);
      try { personas[name] = parsePersona(name, readFileSync(join(dir, f), 'utf8')); }
      catch (e) { problems.push(...(e instanceof ConfigError ? e.problems : [String(e)])); }
    }
  }

  const prompts: Record<string, string> = {};
  const rawStages: Raw[] = Array.isArray(raw.stages) ? raw.stages : [];
  if (!Array.isArray(raw.stages) || !rawStages.length) problems.push('stages must be a non-empty list');
  const ids = rawStages.map(s => s?.id);
  const seen = new Set<string>();
  const stages: Stage[] = [];

  for (const [i, s] of rawStages.entries()) {
    const label = typeof s?.id === 'string' ? `stage ${s.id}` : `stage #${i + 1}`;
    if (!s || typeof s !== 'object') { problems.push(`${label}: not a mapping`); continue; }
    for (const k of Object.keys(s)) if (!STAGE_KEYS.includes(k)) problems.push(`${label}: unknown key ${k}`);
    if (typeof s.id !== 'string' || !s.id) problems.push(`${label}: id is required`);
    else if (seen.has(s.id)) problems.push(`${label}: duplicate id`);
    else seen.add(s.id);

    if (s.owner !== undefined && s.owners !== undefined) problems.push(`${label}: owner and owners are both set`);
    else if (s.owner === undefined && s.owners === undefined && !s.script) {
      problems.push(`${label}: needs owner, owners or script`);
    }
    if (s.owner !== undefined && s.owner !== 'human' && !has(personas, s.owner)) {
      problems.push(`${label}: unknown persona ${s.owner}`);
    }
    if (s.owners !== undefined) {
      if (!Array.isArray(s.owners)) problems.push(`${label}: owners must be a list`);
      else for (const o of s.owners) if (!has(personas, o)) problems.push(`${label}: unknown persona ${o}`);
    }
    if (s.judge !== undefined && !has(personas, s.judge)) problems.push(`${label}: unknown judge persona ${s.judge}`);
    if (s.gate !== undefined && s.gate !== 'human') problems.push(`${label}: gate must be human`);
    if (s.on_reject !== undefined && !ids.includes(s.on_reject)) {
      problems.push(`${label}: on_reject names unknown stage ${s.on_reject}`);
    }
    for (const k of ['prompt', 'instructions'] as const) {
      if (s[k] === undefined) continue;
      const p = resolve(root, String(s[k]));
      if (p !== root && !p.startsWith(root + sep)) problems.push(`${label}: ${k} file ${s[k]} is outside the project`);
      else if (!existsSync(p)) problems.push(`${label}: ${k} file ${s[k]} not found`);
      else if (!statSync(p).isFile()) problems.push(`${label}: ${k} file ${s[k]} is not a file`);
      else prompts[s[k]] = readFileSync(p, 'utf8');
    }
    for (const k of ['max_attempts', 'timeout']) {
      if (s[k] !== undefined && !isPosInt(s[k])) problems.push(`${label}: ${k} must be a positive integer`);
    }
    if (s.check !== undefined) {
      const c = s.check;
      if (!c || typeof c !== 'object' || Array.isArray(c) || !Object.values(c).every(v => typeof v === 'string')) {
        problems.push(`${label}: check must map repo names to command strings`);
      } else {
        for (const r of Object.keys(c)) if (!has(raw.repos ?? {}, r)) problems.push(`${label}: check names undeclared repo ${r}`);
      }
    }

    stages.push({
      id: s.id, owner: s.owner, owners: s.owners, prompt: s.prompt, instructions: s.instructions,
      script: s.script, check: s.check, goal: s.goal, judge: s.judge, gate: s.gate, onReject: s.on_reject,
      maxAttempts: s.max_attempts ?? 3, timeoutMin: s.timeout ?? 60,
    });
  }

  if (raw.supervisor !== undefined && !has(personas, raw.supervisor)) {
    problems.push(`supervisor: unknown persona ${raw.supervisor}`);
  }

  if (problems.length) throw new ConfigError(`invalid project config:\n- ${problems.join('\n- ')}`, problems);

  const lim = raw.limits ?? {};
  const plain: ProjectConfig['personas'] = { ...personas };
  return {
    name: raw.name, root, repos, branch: raw.branch ?? 'feat/{key}-{slug}',
    limits: {
      maxActiveTickets: lim.max_active_tickets ?? 5,
      maxAgents: lim.max_agents ?? 8,
      tokensPerTicket: lim.tokens_per_ticket ?? 2000000,
    },
    setup: raw.setup, neverAuto: raw.never_auto ?? [], askFirst: raw.ask_first ?? DEFAULT_ASK_FIRST,
    supervisor: raw.supervisor, stages, review: raw.review,
    vault: raw.vault,
    personas: plain, prompts,
  };
}

export function unsupportedFields(config: ProjectConfig): string[] {
  const out: string[] = [];
  for (const s of config.stages) {
    for (const f of ['owners', 'script', 'goal', 'judge'] as const) {
      if (s[f] !== undefined) out.push(`stage ${s.id}: ${f}`);
    }
  }
  return out;
}

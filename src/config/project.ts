import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import { AUDIENCES, type ProjectConfig, type ReviewConfig, type Stage } from '../types';
import { stateDir } from '../paths';
import { ConfigError, parsePersona, READ_ONLY, SUPERVISOR_POWERS } from './persona';
import { vaultPathProblem, vaultTempProblem } from './vault';

export { ConfigError, parsePersona };

const TOP_KEYS = ['name', 'repos', 'branch', 'limits', 'setup', 'never_auto', 'ask_first', 'supervisor',
  'stages', 'flows', 'default_flow', 'resume', 'review', 'vault', 'trusted_git_programs', 'drift', 'notifications'];
const STAGE_KEYS = ['id', 'owner', 'owners', 'prompt', 'instructions', 'script', 'check', 'goal', 'judge',
  'gate', 'on_reject', 'max_attempts', 'timeout', 'self_audit', 'panel', 'panel_prompt', 'audience'];
/** The agents drover can hold to a directory of their own: a reviewer, a judge or a brief writer runs one of them. */
export const SEAT_AGENTS = ['claude', 'codex', 'fake'];
/** The agents that may keep the vault: no Codex agent that writes has run under drover yet (`CODEX_MAY_WRITE`). */
const KEEPER_AGENTS = ['claude', 'fake'];

/** The spec's defaults for `limits.max_active_tickets` and `limits.max_agents` (section 8). */
export const DEFAULT_LIMITS = { maxActiveTickets: 5, maxAgents: 8 } as const;

const DEFAULT_ASK_FIRST: Record<string, string[]> = {
  data_model: ['**/migrations/**', '**/schema.*', '**/models/**', '**/entities/**'],
  dependencies: ['**/package.json', '**/Cargo.toml', '**/go.mod', '**/pyproject.toml'],
  contracts: ['**/openapi.*', '**/*.proto', '**/contracts/**'],
  infra: ['.github/**', '**/Dockerfile*', '**/infra/**', '**/auth/**'],
  architecture: ['ARCHITECTURE.md', 'docs/decisions/**', '.dependency-cruiser.*', '.importlinter'],
};

type Raw = Record<string, any>;

// Stage ids and repo names become part of file paths and log entries; the project name may also hold dots.
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** What the board calls its own parts: no flow has one of these names in any case, so a flow's row is never taken for the reviews' row. */
const BOARD_NAMES = ['board', 'inbox', 'reviews'];
const ID_RULE = 'letters, digits, _ and - only, starting with a letter or digit, at most 64 characters';

const isPosInt = (v: unknown): boolean => Number.isInteger(v) && (v as number) > 0;
const isStrList = (v: unknown): boolean => Array.isArray(v) && v.every(x => typeof x === 'string');
const has = (o: object, k: unknown): boolean => typeof k === 'string' && Object.hasOwn(o, k);
const isMap = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
/** 1 to 8 names, none twice: a panel's reviewers. */
const isPanel = (v: unknown): boolean => isStrList(v) && (v as string[]).length >= 1 && (v as string[]).length <= 8 && new Set(v as string[]).size === (v as string[]).length;
/** A goal, in a stage and in `drover loop` alike: 1 to 4000 characters with no control character other than a line feed. */
export const goalOk = (goal: string): boolean => goal.length >= 1 && goal.length <= 4000 && !/\p{Cc}/u.test(goal.replaceAll('\n', ''));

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
  if (raw.name === undefined || raw.name === null || raw.name === '') problems.push('name is required');
  else if (typeof raw.name !== 'string' || !NAME.test(raw.name)) problems.push(`name must be ${ID_RULE} (dots allowed)`);
  if (raw.branch !== undefined && (typeof raw.branch !== 'string' || !raw.branch.includes('{key}'))) {
    problems.push('branch must be a string containing {key}');
  }

  const repos: Record<string, string> = {};
  if (!isMap(raw.repos) || !Object.keys(raw.repos).length) {
    problems.push('repos must name at least one repo');
  } else {
    for (const [name, p] of Object.entries(raw.repos)) {
      if (!ID.test(name)) problems.push(`repo name ${name} must be ${ID_RULE}`);
      if (typeof p !== 'string' || !p) { problems.push(`repo ${name}: the path must be a string`); continue; }
      const abs = expand(p, root);
      repos[name] = abs;
      if (!existsSync(abs) || !statSync(abs).isDirectory()) problems.push(`repo ${name}: ${abs} does not exist`);
    }
  }

  if (raw.limits !== undefined && (typeof raw.limits !== 'object' || raw.limits === null || Array.isArray(raw.limits))) {
    problems.push('limits must be a mapping');
  } else {
    for (const k of ['max_active_tickets', 'max_agents', 'tokens_per_ticket', 'supervisor_tokens', 'limit_probe_min']) {
      const v = raw.limits?.[k];
      if (v !== undefined && !isPosInt(v)) problems.push(`limits.${k} must be a positive integer`);
    }
    const billing = raw.limits?.billing;
    if (billing !== undefined && !(isMap(billing) && Object.entries(billing).every(([k, v]) => SEAT_AGENTS.includes(k) && (v === 'subscription' || v === 'api')))) {
      problems.push('limits.billing must map claude, codex or fake to subscription or api');
    }
    const warnAt = raw.limits?.warn_at;
    if (warnAt !== undefined && !(Number.isInteger(warnAt) && warnAt >= 1 && warnAt <= 99)) problems.push('limits.warn_at must be an integer from 1 to 99');
  }
  if (raw.resume !== undefined && typeof raw.resume !== 'boolean') problems.push('resume must be true or false');
  if (raw.notifications !== undefined && typeof raw.notifications !== 'boolean') problems.push('notifications must be true or false');
  if (raw.never_auto !== undefined && !isStrList(raw.never_auto)) problems.push('never_auto must be a list of strings');
  if (raw.trusted_git_programs !== undefined && !isStrList(raw.trusted_git_programs)) problems.push('trusted_git_programs must be a list of strings');
  if (raw.drift !== undefined) {
    if (!isMap(raw.drift)) problems.push('drift must be a mapping');
    else {
      for (const k of Object.keys(raw.drift)) if (k !== 'linters') problems.push(`drift: unknown key ${k}`);
      if (raw.drift.linters !== undefined && typeof raw.drift.linters !== 'boolean') problems.push('drift.linters must be true or false');
    }
  }
  if (raw.ask_first !== undefined) {
    const a = raw.ask_first;
    if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.values(a).every(isStrList)) {
      problems.push('ask_first must map each category to a list of strings');
    } else {
      // A gate shows a category before the human's reason (policy/scope.ts `importantText`): its name is plain.
      for (const name of Object.keys(a)) if (!ID.test(name)) problems.push(`ask_first category ${name} must be ${ID_RULE}`);
    }
  }

  const personas: ProjectConfig['personas'] = Object.create(null);
  const dir = join(root, 'personas');
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter(f => f.endsWith('.md')).sort()) {
      const name = f.slice(0, -3);
      if (name === 'human') { problems.push('persona human: the name is reserved for the human owner of a stage'); continue; }
      try { personas[name] = parsePersona(name, readFileSync(join(dir, f), 'utf8')); }
      catch (e) { problems.push(...(e instanceof ConfigError ? e.problems : [String(e)])); }
    }
  }

  const prompts: Record<string, string> = {};
  /** A file of the project whose contents a ticket takes with it: inside the project, a regular file. */
  const snapshotFile = (label: string, value: unknown): void => {
    if (typeof value !== 'string' || !value) return void problems.push(`${label} must be a file path`);
    const p = resolve(root, value);
    if (p !== root && !p.startsWith(root + sep)) problems.push(`${label} file ${value} is outside the project`);
    else if (!existsSync(p)) problems.push(`${label} file ${value} not found`);
    else if (!statSync(p).isFile()) problems.push(`${label} file ${value} is not a file`);
    else prompts[value] = readFileSync(p, 'utf8');
  };
  if (raw.setup !== undefined) snapshotFile('setup', raw.setup);
  let vault: ProjectConfig['vault'];
  if (raw.vault !== undefined) {
    if (!isMap(raw.vault)) problems.push('vault must be a mapping');
    else {
      if (typeof raw.vault.path !== 'string' || !raw.vault.path) problems.push('vault.path must be a string');
      else {
        const path = expand(raw.vault.path, root);
        vault = { ...raw.vault, path };
        const problem = vaultTempProblem(path) ?? vaultPathProblem(path, { root, repos: Object.values(repos), state: stateDir() }); // under test: its spelling first, before anything asks where it leads
        if (problem) problems.push(problem);
      }
      if (raw.vault.mcp !== undefined && typeof raw.vault.mcp !== 'string') problems.push('vault.mcp must be a string');
    }
  }
  // A reviewer, a judge or a brief writer reads and nothing else, in a directory of its own (launched with `read_code` alone, whatever its file says).
  const readOnly = (label: string, p: unknown): void => {
    if (has(personas, p) && personas[p as string]!.can.some(c => !READ_ONLY.includes(c))) problems.push(`${label}: persona ${p} may hold only ${READ_ONLY.join(', ')}`);
  };
  const seatAgent = (label: string, p: unknown): void => {
    // No sandbox and no hook hold an OpenCode or Cursor agent (launch.ts): the supervisor's rule, below.
    if (has(personas, p) && !SEAT_AGENTS.includes(personas[p as string]!.agent)) {
      problems.push(`${label}: persona ${p} runs ${personas[p as string]!.agent}, which drover cannot hold to its own directory; use claude, codex or fake`);
    }
  };
  /** `write_vault` is held by the persona that keeps the vault and by no other: a stage's owner, a reviewer, a judge, the supervisor. */
  const noVault = (label: string, p: unknown): void => {
    if (has(personas, p) && personas[p as string]!.can.includes('write_vault')) problems.push(`${label}: persona ${p} holds write_vault, which only a remember stage's owner may hold`);
  };
  /** A keeper writes in the vault from a directory of its own: Claude Code or the fake agent. */
  const keeperAgent = (label: string, p: unknown): void => {
    if (has(personas, p) && !KEEPER_AGENTS.includes(personas[p as string]!.agent)) {
      problems.push(`${label}: persona ${p} runs ${personas[p as string]!.agent}, which drover cannot hold to its own directory; use claude or fake`);
    }
  };
  let review: ReviewConfig | undefined;
  if (raw.review !== undefined) {
    const r = raw.review;
    if (!isMap(r)) problems.push('review must be a mapping');
    else {
      if (r.owners !== undefined && !isStrList(r.owners)) problems.push('review.owners must be a list of personas');
      else if (!isPanel(r.owners)) problems.push('review.owners must list 1 to 8 different personas');
      else for (const o of r.owners) {
        if (!has(personas, o)) problems.push(`review.owners: unknown persona ${o}`);
        seatAgent('review.owners', o);
        noVault('review.owners', o);
      }
      for (const k of ['prompt', 'brief', 'brief_prompt', 'remember']) {
        if (r[k] !== undefined && typeof r[k] !== 'string') problems.push(`review.${k} must be a string`);
      }
      if (r.brief === undefined) problems.push('review.brief is required');
      else if (typeof r.brief === 'string' && !has(personas, r.brief)) problems.push(`review.brief: unknown persona ${r.brief}`);
      seatAgent('review.brief', r.brief);
      noVault('review.brief', r.brief);
      if (typeof r.remember === 'string') {
        if (!has(personas, r.remember)) problems.push(`review.remember: unknown persona ${r.remember}`);
        else if (!personas[r.remember]!.can.includes('write_vault')) problems.push(`review.remember: persona ${r.remember} must hold write_vault`);
        keeperAgent('review.remember', r.remember);
      }
      for (const k of ['prompt', 'brief_prompt']) if (typeof r[k] === 'string') snapshotFile(`review.${k}`, r[k]);
      review = { owners: r.owners, prompt: r.prompt, brief: r.brief, briefPrompt: r.brief_prompt, remember: r.remember };
    }
  }

  /** One flow's stages, checked; each problem is said with `prefix` (`flow <name>: `, or nothing for top-level `stages`). */
  const readStages = (rawStages: Raw[], prefix: string): Stage[] => {
    const say = (problem: string) => void problems.push(prefix + problem);
    const ids = rawStages.map(s => s?.id);
    const seen = new Set<string>();
    const stages: Stage[] = [];

    for (const [i, s] of rawStages.entries()) {
      const label = typeof s?.id === 'string' ? `stage ${s.id}` : `stage #${i + 1}`;
      if (!s || typeof s !== 'object') { say(`${label}: not a mapping`); continue; }
      for (const k of Object.keys(s)) if (!STAGE_KEYS.includes(k)) say(`${label}: unknown key ${k}`);
      if (typeof s.id !== 'string' || !s.id) say(`${label}: id is required`);
      else if (!ID.test(s.id)) say(`stage #${i + 1}: id must be ${ID_RULE}`);
      else if (seen.has(s.id)) say(`${label}: duplicate id`);
      else seen.add(s.id);

      // `watch` is drover's own stage: no owner and no script; what it sends back passes the pr gate again, so the human bounds it.
      const watch = s.id === 'watch';
      if (watch) {
        const pr = ids.indexOf('pr');
        if (Object.keys(s).some(k => k !== 'id' && k !== 'on_reject')) say(`${label}: is drover's own: it takes on_reject and nothing else`);
        if (s.on_reject === undefined) say(`${label}: needs on_reject`);
        if (pr < 0 || pr > i) say(`${label}: needs a pr stage before it`);
        else if (s.on_reject !== undefined && ids.includes(s.on_reject) && !ids.slice(0, pr + 1).includes(s.on_reject)) say(`${label}: on_reject must name pr or a stage before it`);
      }
      // `remember` is drover's own stage too: its owner keeps the vault from a seat (`Stage.keeper`), so the stage has no owner.
      const remember = s.id === 'remember';
      if (remember) {
        if (Object.keys(s).some(k => !['id', 'owner', 'prompt', 'timeout'].includes(k))) say(`${label}: is drover's own: it takes owner, prompt and timeout and nothing else`);
        if (!has(personas, s.owner) || !personas[s.owner]!.can.includes('write_vault')) say(`${label}: needs an owner that holds write_vault`);
        if (ids[i - 1] !== 'pr') say(`${label}: must come right after pr`);
        keeperAgent(`${prefix}${label}: owner`, s.owner);
      } else noVault(`${prefix}${label}`, s.owner);
      if (s.owner !== undefined && s.owners !== undefined) say(`${label}: owner and owners are both set`);
      else if (s.owner === undefined && s.owners === undefined && !s.script && !watch && !remember) {
        say(`${label}: needs owner, owners or script`);
      }
      if (s.owner !== undefined && s.owner !== 'human' && !has(personas, s.owner)) {
        say(`${label}: unknown persona ${s.owner}`);
      }
      if (s.owners !== undefined) {
        if (!Array.isArray(s.owners)) say(`${label}: owners must be a list`);
        else {
          if (!isPanel(s.owners)) say(`${label}: owners must list 1 to 8 different personas`);
          for (const o of new Set(s.owners)) {
            if (!has(personas, o)) say(`${label}: unknown persona ${o}`);
            readOnly(`${prefix}${label}: owners`, o);
            seatAgent(`${prefix}${label}: owners`, o);
            noVault(`${prefix}${label}: owners`, o);
          }
          if (['check', 'goal', 'judge', 'script'].some(k => s[k] !== undefined)) say(`${label}: owners cannot be combined with check, goal, judge or script`);
        }
      }
      // A panel before the stage's gate (addendum 9.2): read-only reviewers of what a persona's gated stage made.
      if (s.panel !== undefined) {
        if (!isPanel(s.panel)) say(`${label}: panel must list 1 to 8 different personas`);
        else for (const o of s.panel) {
          if (!has(personas, o)) say(`${label}: unknown persona ${o}`);
          readOnly(`${prefix}${label}: panel`, o);
          seatAgent(`${prefix}${label}: panel`, o);
          noVault(`${prefix}${label}: panel`, o);
        }
        if (s.owner === undefined || s.owner === 'human' || s.gate !== 'human') say(`${label}: panel needs a persona owner and gate: human`);
        if (['owners', 'goal', 'judge'].some(k => s[k] !== undefined)) say(`${label}: panel cannot be combined with owners, goal or judge`);
      }
      if (s.panel_prompt !== undefined) {
        if (s.panel === undefined) say(`${label}: panel_prompt needs panel`);
        else snapshotFile(`${prefix}${label}: panel_prompt`, s.panel_prompt);
      }
      if (s.judge !== undefined && !has(personas, s.judge)) say(`${label}: unknown judge persona ${s.judge}`);
      readOnly(`${prefix}${label}: judge`, s.judge);
      seatAgent(`${prefix}${label}: judge`, s.judge);
      noVault(`${prefix}${label}: judge`, s.judge);
      if ((s.goal === undefined) !== (s.judge === undefined)) say(`${label}: goal and judge are set together`);
      if (s.gate !== undefined && s.gate !== 'human') say(`${label}: gate must be human`);
      // Who the stage's gate or human task is for: a label on that ask.
      if (s.audience !== undefined) {
        if (!AUDIENCES.includes(s.audience)) say(`${label}: audience must be product, design or engineering`);
        if (s.gate !== 'human' && s.owner !== 'human' && !watch && !remember) say(`${label}: audience needs gate: human or a human owner`);
      }
      if (s.id === 'pr' && (s.gate !== 'human' || s.owner === undefined || s.owner === 'human')) {
        say(`${label}: needs gate: human and a persona owner (drover pushes only after you approve)`);
      }
      if (s.id === 'pr') seatAgent(`${prefix}${label}: owner`, s.owner); // nothing holds an OpenCode or Cursor agent off the branch that is pushed
      if (s.on_reject === 'remember') say(`${label}: on_reject cannot name remember: nothing is sent back to the stage that keeps the vault`);
      else if (s.on_reject !== undefined && !ids.includes(s.on_reject)) {
        say(`${label}: on_reject names unknown stage ${s.on_reject}`);
      }
      for (const k of ['prompt', 'instructions'] as const) {
        if (s[k] !== undefined) snapshotFile(`${prefix}${label}: ${k}`, s[k]);
      }
      for (const k of ['script', 'goal']) {
        if (s[k] !== undefined && typeof s[k] !== 'string') say(`${label}: ${k} must be a string`);
      }
      if (typeof s.script === 'string') snapshotFile(`${prefix}${label}: script`, s.script);
      if (typeof s.goal === 'string' && !goalOk(s.goal)) say(`${label}: goal must be 1 to 4000 characters with no control character other than a line feed`);
      for (const k of ['max_attempts', 'timeout']) {
        if (s[k] !== undefined && !isPosInt(s[k])) say(`${label}: ${k} must be a positive integer`);
      }
      if (s.check !== undefined) {
        const c = s.check;
        if (!c || typeof c !== 'object' || Array.isArray(c) || !Object.values(c).every(v => typeof v === 'string')) {
          say(`${label}: check must map repo names to command strings`);
        } else {
          for (const r of Object.keys(c)) if (!has(raw.repos ?? {}, r)) say(`${label}: check names undeclared repo ${r}`);
        }
      }
      if (s.self_audit !== undefined && !watch) {
        if (typeof s.self_audit !== 'boolean') say(`${label}: self_audit must be true or false`);
        else if (s.owner === undefined || s.owner === 'human') say(`${label}: self_audit cannot be set on an owners, human or script-only stage`);
      }

      if (remember) {
        stages.push({ id: s.id, keeper: s.owner, prompt: s.prompt, maxAttempts: 1, timeoutMin: s.timeout ?? 20, selfAudit: false });
        continue;
      }
      stages.push({
        id: s.id, owner: s.owner, owners: s.owners, prompt: s.prompt, instructions: s.instructions,
        script: s.script, check: s.check, goal: s.goal, judge: s.judge, gate: s.gate, onReject: s.on_reject,
        panel: s.panel, panelPrompt: s.panel_prompt, audience: s.audience,
        maxAttempts: s.max_attempts ?? 3, timeoutMin: s.timeout ?? 60,
        // A persona that edits code audits its own work before `done`, unless the stage says otherwise.
        selfAudit: s.self_audit ?? (has(personas, s.owner) && personas[s.owner]!.can.includes('edit_code')),
      });
    }
    return stages;
  };

  // Top-level `stages` are one flow named `default`; `flows` names several, each checked by itself.
  const flows: Record<string, Stage[]> = {};
  if (raw.flows === undefined) {
    const rawStages: Raw[] = Array.isArray(raw.stages) ? raw.stages : [];
    if (!rawStages.length) problems.push('stages must be a non-empty list');
    flows.default = readStages(rawStages, '');
  } else {
    if (raw.stages !== undefined) problems.push('stages and flows are both set');
    if (!isMap(raw.flows) || !Object.keys(raw.flows).length || !Object.values(raw.flows).every(v => Array.isArray(v) && v.length)) {
      problems.push('flows must map each flow name to a non-empty list of stages');
    } else {
      for (const [name, list] of Object.entries(raw.flows)) {
        if (!ID.test(name)) problems.push(`flow name ${name} must be ${ID_RULE}`);
        else if (BOARD_NAMES.includes(name.toLowerCase())) problems.push(`flow name ${name} is a name of the board's own (${BOARD_NAMES.join(', ')})`);
        flows[name] = readStages(list, `flow ${name}: `);
      }
      if (Object.keys(flows).length > 1 && raw.default_flow === undefined) problems.push('default_flow is required when flows has more than one entry');
    }
  }
  if (raw.default_flow !== undefined && !has(flows, raw.default_flow)) problems.push(`default_flow names unknown flow ${raw.default_flow}`);
  // `default` is the name of the one flow of a file with top-level `stages`: among several it is never a flow beside the default one.
  else if (raw.default_flow !== undefined && raw.default_flow !== 'default' && has(flows, 'default')) problems.push('a flow named default must be the default_flow');

  if (raw.supervisor !== undefined && !has(personas, raw.supervisor)) {
    problems.push(`supervisor: unknown persona ${raw.supervisor}`);
  } else if (raw.supervisor !== undefined && personas[raw.supervisor]!.can.some(p => !SUPERVISOR_POWERS.includes(p))) {
    problems.push(`supervisor: persona ${raw.supervisor} may hold only ${SUPERVISOR_POWERS.join(', ')}`);
  } else if (raw.supervisor !== undefined && !['claude', 'codex', 'fake'].includes(personas[raw.supervisor]!.agent)) {
    // No sandbox and no hook hold an OpenCode or Cursor agent (launch.ts), and a turn has no diff check after it.
    problems.push(`supervisor: persona ${raw.supervisor} runs ${personas[raw.supervisor]!.agent}, which drover cannot hold to its own directory; use claude, codex or fake`);
  }
  noVault('supervisor', raw.supervisor);

  if (problems.length) throw new ConfigError(`invalid project config:\n- ${problems.join('\n- ')}`, problems);

  const lim = raw.limits ?? {};
  const defaultFlow: string = raw.default_flow ?? Object.keys(flows)[0];
  const plain: ProjectConfig['personas'] = { ...personas };
  return {
    name: raw.name, root, repos, branch: raw.branch ?? 'feat/{key}-{slug}',
    limits: {
      maxActiveTickets: lim.max_active_tickets ?? DEFAULT_LIMITS.maxActiveTickets,
      maxAgents: lim.max_agents ?? DEFAULT_LIMITS.maxAgents,
      tokensPerTicket: lim.tokens_per_ticket ?? 2000000,
      supervisorTokens: lim.supervisor_tokens ?? 2000000,
      billing: { claude: 'subscription', codex: 'subscription', fake: 'subscription', ...lim.billing },
      warnAt: lim.warn_at ?? 80, limitProbeMin: lim.limit_probe_min ?? 30,
    },
    setup: raw.setup, neverAuto: raw.never_auto ?? [], askFirst: raw.ask_first ?? DEFAULT_ASK_FIRST,
    supervisor: raw.supervisor, stages: flows[defaultFlow]!, review,
    vault, flows, defaultFlow, resume: raw.resume ?? true, notifications: raw.notifications ?? true, trustedGitPrograms: raw.trusted_git_programs ?? [],
    drift: { linters: raw.drift?.linters ?? true }, personas: plain, prompts,
  };
}

/** The config a ticket of flow `name` takes with it: that flow alone, as its stages and its one flow. Null when there is no such flow. */
export function flowConfig(config: ProjectConfig, name: string): ProjectConfig | null {
  if (!has(config.flows, name)) return null;
  const stages = config.flows[name]!;
  return { ...config, stages, flows: { [name]: stages }, defaultFlow: name };
}

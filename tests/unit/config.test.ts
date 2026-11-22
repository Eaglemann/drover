import { afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, loadProject, parsePersona, unsupportedFields } from '../../src/config/project';
import { ensureFixtureRepos, FIXTURE, removeTempProjects, writeTempProject } from './helpers-config';

beforeAll(ensureFixtureRepos);

const problemsOf = (root: string): string[] => {
  try { loadProject(root); } catch (e) { return (e as ConfigError).problems; }
  throw new Error('should throw');
};

test('persona front matter and body', () => {
  const p = parsePersona('minimalist', '---\nagent: claude\nmodel: opus\ncan: [edit_code, run_tests, commit]\n---\nSmallest change.\n');
  expect(p).toEqual({ name: 'minimalist', agent: 'claude', model: 'opus', effort: undefined, can: ['edit_code', 'run_tests', 'commit'], prompt: 'Smallest change.' });
});

test('persona with unknown power or agent is refused', () => {
  expect(() => parsePersona('x', '---\nagent: codex\ncan: [fly]\n---\n')).toThrow(ConfigError);
  expect(() => parsePersona('x', '---\nagent: hal\ncan: []\n---\n')).toThrow(ConfigError);
});

test('opencode and cursor may only hold read-only powers', () => {
  expect(() => parsePersona('x', '---\nagent: opencode\ncan: [edit_code]\n---\n')).toThrow(/read_code, comment, reject_stage/);
  expect(() => parsePersona('x', '---\nagent: cursor\ncan: [read_code, comment]\n---\n')).not.toThrow();
});

test('fixture loads with defaults applied', () => {
  const c = loadProject(FIXTURE);
  expect(c.stages.map(s => s.id)).toEqual(['intake', 'spec', 'build', 'review', 'test', 'pr']);
  expect(c.stages[0]!.maxAttempts).toBe(3);
  expect(c.stages[0]!.timeoutMin).toBe(60);
  expect(c.limits).toEqual({ maxActiveTickets: 5, maxAgents: 8, tokensPerTicket: 2000000, supervisorTokens: 2000000 });
  expect(c.supervisor).toBeUndefined();
  expect(c.personas.planner!.agent).toBe('fake');
  expect(c.prompts['prompts/build.md']).toContain('build');
  expect(c.root).toBe(FIXTURE);
  expect(c.repos).toEqual({ api: join(FIXTURE, 'repos/api'), web: join(FIXTURE, 'repos/web') });
  expect(Object.keys(c.askFirst).sort()).toEqual(['architecture', 'contracts', 'data_model', 'dependencies', 'infra']);
  expect(c.stages[4]!.owner).toBe('human');
  expect(c.prompts['prompts/manual-test.md']).toContain('manual-test');
  expect(c.stages[3]!.onReject).toBe('build');
});

test('every problem is reported at once', () => {
  const problems = problemsOf(writeTempProject({ stages: [
    { id: 'a', owner: 'ghost', prompt: 'prompts/none.md' },
    { id: 'a', owner: 'human', on_reject: 'nowhere' },
  ] }));
  expect(problems.length).toBeGreaterThanOrEqual(4);
  expect(problems.join('\n')).toMatch(/unknown persona ghost/);
  expect(problems.join('\n')).toMatch(/prompts\/none\.md not found/);
  expect(problems.join('\n')).toMatch(/duplicate id/);
  expect(problems.join('\n')).toMatch(/on_reject names unknown stage nowhere/);
});

test('owner and owners together, or neither with no script, is a problem', () => {
  const both = problemsOf(writeTempProject({ stages: [{ id: 'a', owner: 'planner', owners: ['skeptic'] }] }));
  expect(both.join('\n')).toMatch(/owner and owners are both set/);
  const neither = problemsOf(writeTempProject({ stages: [{ id: 'a' }] }));
  expect(neither.join('\n')).toMatch(/needs owner, owners or script/);
  expect(() => loadProject(writeTempProject({ stages: [{ id: 'a', script: 'scripts/x.ts' }] }))).not.toThrow();
});

test('unknown keys, judge and supervisor must be valid', () => {
  const p = problemsOf(writeTempProject({ bogus: 1, supervisor: 'nobody', stages: [{ id: 'a', owner: 'human', judge: 'ghost', extra: 1 }] })).join('\n');
  expect(p).toMatch(/unknown key: bogus/);
  expect(p).toMatch(/supervisor: unknown persona nobody/);
  expect(p).toMatch(/unknown judge persona ghost/);
  expect(p).toMatch(/unknown key extra/);
});

test('unsupportedFields names stage and field', () => {
  const c = loadProject(writeTempProject({ stages: [{ id: 'review', owners: ['skeptic'], prompt: 'prompts/review.md' }] }));
  expect(unsupportedFields(c)).toEqual(['stage review: owners']);
  expect(unsupportedFields(loadProject(FIXTURE))).toEqual([]);
});

const dirs: string[] = [];
const savedHome = process.env.HOME;
afterEach(() => { process.env.HOME = savedHome; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); removeTempProjects(); });

test('repo paths expand ~ and must exist', () => {
  const home = mkdtempSync(join(tmpdir(), 'drover-home-'));
  dirs.push(home);
  mkdirSync(join(home, 'work/api'), { recursive: true });
  process.env.HOME = home;
  const ok = loadProject(writeTempProject({ repos: { api: '~/work/api', web: '~/work/api' } }));
  expect(ok.repos.api).toBe(join(home, 'work/api'));

  const missing = problemsOf(writeTempProject({ repos: { api: '~/work/nope', web: '~/work/nope' } }));
  expect(missing.join('\n')).toContain(join(home, 'work/nope'));
  expect(() => loadProject(writeTempProject({ repos: { api: '~/work/nope', web: '~/work/nope' } }))).toThrow(/work\/nope/);

  const abs = join(home, 'work/api');
  expect(loadProject(writeTempProject({ repos: { api: abs, web: abs } })).repos.api).toBe(abs);
});

test('bad scalar and collection shapes are problems', () => {
  const one = (overrides: Record<string, unknown>) => problemsOf(writeTempProject(overrides)).join('\n');
  const st = (extra: object) => ({ stages: [{ id: 'a', owner: 'planner', ...extra }] });
  expect(one(st({ max_attempts: 'x' }))).toMatch(/max_attempts must be a positive integer/);
  expect(one(st({ max_attempts: 0 }))).toMatch(/max_attempts must be a positive integer/);
  expect(one(st({ timeout: -5 }))).toMatch(/timeout must be a positive integer/);
  expect(one({ limits: { max_agents: 'many' } })).toMatch(/limits.max_agents/);
  expect(one({ limits: { tokens_per_ticket: 0 } })).toMatch(/limits.tokens_per_ticket/);
  expect(one({ never_auto: 'x' })).toMatch(/never_auto must be a list/);
  expect(one({ never_auto: [1] })).toMatch(/never_auto must be a list/);
  expect(one({ ask_first: { infra: 'x' } })).toMatch(/ask_first must map/);
  expect(one({ ask_first: ['x'] })).toMatch(/ask_first must map/);
  expect(one(st({ check: 'true' }))).toMatch(/check must map/);
  expect(one(st({ check: { api: 1 } }))).toMatch(/check must map/);
  expect(one(st({ check: { apii: 'true' } }))).toMatch(/check names undeclared repo apii/);
});

test('prompt path problems and prototype names are not crashes', () => {
  const one = (overrides: Record<string, unknown>) => problemsOf(writeTempProject(overrides)).join('\n');
  expect(one({ stages: [{ id: 'a', owner: 'planner', prompt: 'prompts' }] })).toMatch(/not a file/);
  expect(one({ stages: [{ id: 'a', owner: 'planner', prompt: '../outside.md' }] })).toMatch(/outside the project/);
  expect(one({ stages: [{ id: 'a', owner: 'constructor' }] })).toMatch(/unknown persona constructor/);
  expect(() => parsePersona('x', '---\nagent: [unclosed\n---\n')).toThrow(ConfigError);
});

test('names that become part of a path are restricted', () => {
  const one = (overrides: Record<string, unknown>) => problemsOf(writeTempProject(overrides)).join('\n');
  expect(one({ stages: [{ id: 'x/../../../../escaped', owner: 'planner' }] })).toMatch(/stage #1: id must be/);
  expect(one({ stages: [{ id: 'x'.repeat(65), owner: 'planner' }] })).toMatch(/id must be/);
  expect(one({ name: 'a/b' })).toMatch(/name must be/);
  expect(one({ name: 'a\nb' })).toMatch(/name must be/);
  expect(one({ name: 7 })).toMatch(/name must be/);
  expect(one({ repos: { 'api:x': 'repos/api' } })).toMatch(/repo name api:x must be/);
  expect(one({ repos: { api: 5 } })).toMatch(/repo api: the path must be a string/);
  expect(loadProject(writeTempProject({ name: 'shop.v2_a-b' })).name).toBe('shop.v2_a-b');
});

test('branch, setup, vault, script, goal and review are checked for shape', () => {
  const one = (overrides: Record<string, unknown>) => problemsOf(writeTempProject(overrides)).join('\n');
  const st = (extra: object) => ({ stages: [{ id: 'a', owner: 'planner', ...extra }] });
  expect(one({ branch: 5 })).toMatch(/branch must be a string containing \{key\}/);
  expect(one({ branch: 'feat/{slug}' })).toMatch(/branch must be a string containing \{key\}/);
  expect(one({ setup: ['a'] })).toMatch(/setup must be a file path/);
  expect(one({ vault: 7 })).toMatch(/vault must be a mapping/);
  expect(one({ vault: { path: 1 } })).toMatch(/vault.path must be a string/);
  expect(one({ vault: { path: '~/v', mcp: 3 } })).toMatch(/vault.mcp must be a string/);
  expect(one(st({ script: 5 }))).toMatch(/script must be a string/);
  expect(one(st({ goal: ['x'] }))).toMatch(/goal must be a string/);
  expect(one(st({ prompt: 5 }))).toMatch(/prompt must be a file path/);
  expect(one({ review: 'x' })).toMatch(/review must be a mapping/);
  expect(one({ review: { owners: 'skeptic' } })).toMatch(/review.owners must be a list of personas/);
  expect(one({ review: { owners: ['ghost'] } })).toMatch(/review.owners: unknown persona ghost/);
  expect(one({ review: { prompt: 5, brief: [], brief_prompt: {}, remember: 1 } })).toMatch(/review.prompt must be a string[\s\S]*review.brief must be a string[\s\S]*review.brief_prompt must be a string[\s\S]*review.remember must be a string/);
  const ok = loadProject(writeTempProject({
    vault: { path: '~/v', mcp: 'tolaria' },
    review: { owners: ['skeptic'], prompt: 'prompts/review.md', brief: 'planner', brief_prompt: 'prompts/review.md', remember: 'planner' },
  }));
  expect(ok.vault).toEqual({ path: '~/v', mcp: 'tolaria' });
});

test('setup must be a regular file inside the project and its contents are snapshotted', () => {
  const one = (overrides: Record<string, unknown>) => problemsOf(writeTempProject(overrides)).join('\n');
  expect(one({ setup: 'scripts/nope.sh' })).toMatch(/setup file scripts\/nope.sh not found/);
  expect(one({ setup: '../outside.sh' })).toMatch(/setup file ..\/outside.sh is outside the project/);
  expect(one({ setup: 'scripts' })).toMatch(/setup file scripts is not a file/);
  const c = loadProject(writeTempProject({ setup: 'scripts/setup.sh' }));
  expect(c.setup).toBe('scripts/setup.sh');
  expect(c.prompts['scripts/setup.sh']).toContain('fixture setup script');
});

test('a persona file named human is refused: the name is the human owner', () => {
  const root = writeTempProject({});
  writeFileSync(join(root, 'personas/human.md'), '---\nagent: fake\ncan: []\n---\nx\n');
  expect(problemsOf(root).join('\n')).toMatch(/persona human: the name is reserved/);
});

test('supervisor_tokens defaults to 2,000,000 and takes a positive integer', () => {
  expect(loadProject(FIXTURE).limits.supervisorTokens).toBe(2000000);
  expect(loadProject(writeTempProject({ limits: { supervisor_tokens: 500 } })).limits.supervisorTokens).toBe(500);
  expect(problemsOf(writeTempProject({ limits: { supervisor_tokens: 0 } }))).toContain('limits.supervisor_tokens must be a positive integer');
});

test('a supervisor that can edit is refused; one that holds only supervisor powers loads', () => {
  const root = writeTempProject({ supervisor: 'boss' });
  mkdirSync(join(root, 'personas'), { recursive: true });
  writeFileSync(join(root, 'personas/boss.md'), '---\nagent: claude\ncan: [read_code, edit_code]\n---\nBoss.\n');
  expect(problemsOf(root)).toContain('supervisor: persona boss may hold only read_code, nudge_agent, restart_agent, pause_ticket');
  writeFileSync(join(root, 'personas/boss.md'), '---\nagent: claude\ncan: [read_code, nudge_agent, restart_agent, pause_ticket]\n---\nBoss.\n');
  expect(loadProject(root).supervisor).toBe('boss');
});

test('an opencode or cursor supervisor is refused: no sandbox or hook holds it; claude, codex and fake load', () => {
  const root = writeTempProject({ supervisor: 'boss' });
  mkdirSync(join(root, 'personas'), { recursive: true });
  for (const agent of ['opencode', 'cursor']) {
    writeFileSync(join(root, 'personas/boss.md'), `---\nagent: ${agent}\ncan: [read_code]\n---\nBoss.\n`);
    expect(problemsOf(root)).toContain(`supervisor: persona boss runs ${agent}, which drover cannot hold to its own directory; use claude, codex or fake`);
  }
  for (const agent of ['claude', 'codex', 'fake']) {
    writeFileSync(join(root, 'personas/boss.md'), `---\nagent: ${agent}\ncan: [read_code]\n---\nBoss.\n`);
    expect(loadProject(root).supervisor).toBe('boss');
  }
});

test('the planner may not supervise: it holds comment and reject_stage', () => {
  expect(problemsOf(writeTempProject({ supervisor: 'planner' }))).toContain('supervisor: persona planner may hold only read_code, nudge_agent, restart_agent, pause_ticket');
});

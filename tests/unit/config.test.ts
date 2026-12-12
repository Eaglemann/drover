import { afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { ConfigError, flowConfig, loadProject, parsePersona } from '../../src/config/project';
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
  expect(c.limits).toEqual({ maxActiveTickets: 5, maxAgents: 8, tokensPerTicket: 2000000, supervisorTokens: 2000000,
    billing: { claude: 'subscription', codex: 'subscription', fake: 'subscription' }, warnAt: 80, limitProbeMin: 30 });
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
  expect(() => loadProject(writeTempProject({ stages: [{ id: 'a', script: 'scripts/setup.sh' }] }))).not.toThrow();
});

test('unknown keys, judge and supervisor must be valid', () => {
  const p = problemsOf(writeTempProject({ bogus: 1, supervisor: 'nobody', stages: [{ id: 'a', owner: 'human', judge: 'ghost', extra: 1 }] })).join('\n');
  expect(p).toMatch(/unknown key: bogus/);
  expect(p).toMatch(/supervisor: unknown persona nobody/);
  expect(p).toMatch(/unknown judge persona ghost/);
  expect(p).toMatch(/unknown key extra/);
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
  for (const name of ['infra (your reason: x)', 'infra: x', 'in fra', '']) expect(one({ ask_first: { [name]: ['x'] } })).toMatch(/ask_first category .* must be letters, digits, _ and - only/); // shown before a human's reason at a gate
  expect(loadProject(writeTempProject({ ask_first: { data_model: ['x'], 'my-infra2': ['y'] } })).askFirst).toEqual({ data_model: ['x'], 'my-infra2': ['y'] });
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
  const ok = loadProject(kept({
    vault: { path: join(tmpdir(), 'v'), mcp: 'tolaria' }, // under a temp root: under test no other place is a vault (config/vault.ts `vaultTempProblem`)
    review: { owners: ['skeptic'], prompt: 'prompts/review.md', brief: 'planner', brief_prompt: 'prompts/review.md', remember: 'keeper' },
  }));
  expect(ok.vault).toEqual({ path: join(tmpdir(), 'v'), mcp: 'tolaria' });
  // `~` in `vault.path` expands as in a repo's path: with a home folder under the temp directory, which is the only place a test's vault may lie
  const home = mkdtempSync(join(tmpdir(), 'drover-home-'));
  dirs.push(home);
  process.env.HOME = home;
  expect(loadProject(kept({ vault: { path: '~/notes/v' } })).vault).toEqual({ path: join(home, 'notes/v') });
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

// ---- plan 4: panels, judges, scripts, pr, watch, the review block, flows, self_audit, resume, limits ----

type RawStage = Record<string, unknown> & { id: string };
/** The fixture's six stages as its drover.yaml gives them. */
const six = (): RawStage[] => parse(readFileSync(join(FIXTURE, 'drover.yaml'), 'utf8')).stages;
/** The fixture's stages with the one called `id` changed. */
const withStage = (id: string, change: (s: RawStage) => Record<string, unknown>): { stages: Record<string, unknown>[] } =>
  ({ stages: six().map(s => (s.id === id ? change(s) : s)) });
const panel = (owners: string[], extra: object = {}) => withStage('review', () => ({ id: 'review', owners, prompt: 'prompts/review.md', on_reject: 'build', ...extra }));
const build = (extra: object) => withStage('build', s => ({ ...s, ...extra }));
const WATCH = { id: 'watch', on_reject: 'pr' };
const stage = (id: string): RawStage => six().find(s => s.id === id)!;
/** A temp project with a read-only persona file per given agent, named `<agent>-reader`. */
function project(overrides: Record<string, unknown>, ...agents: string[]): string {
  const root = writeTempProject(overrides);
  for (const agent of agents) writeFileSync(join(root, `personas/${agent}-reader.md`), `---\nagent: ${agent}\ncan: [read_code]\n---\nReads.\n`);
  return root;
}
const twoFlows = (bug: Record<string, unknown>[], extra: object = {}) => ({ stages: undefined, flows: { feature: six(), bug }, default_flow: 'feature', ...extra });

test('notifications defaults to true, takes false, and refuses anything else', () => {
  expect(loadProject(project({})).notifications).toBe(true);
  expect(loadProject(project({ notifications: false })).notifications).toBe(false);
  expect(problemsOf(project({ notifications: 'no' }))).toEqual(['notifications must be true or false']);
});

test('drift.linters defaults to true, takes false, and refuses anything else', () => { // plan 5, P22
  expect(loadProject(project({})).drift).toEqual({ linters: true });
  expect(loadProject(project({ drift: {} })).drift).toEqual({ linters: true });
  expect(loadProject(project({ drift: { linters: true } })).drift).toEqual({ linters: true });
  expect(loadProject(project({ drift: { linters: false } })).drift).toEqual({ linters: false });
  for (const [drift, problem] of [[{ linters: 'no' }, 'drift.linters must be true or false'], [{ linter: false }, 'drift: unknown key linter'], [false, 'drift must be a mapping'], [['linters'], 'drift must be a mapping']] as const) {
    expect(() => loadProject(project({ drift }))).toThrow(problem);
    expect(problemsOf(project({ drift }))).toEqual([problem]);
  }
  expect(flowConfig(loadProject(project({ drift: { linters: false } })), 'default')!.drift).toEqual({ linters: false }); // what a ticket takes with it
});

test.each<[string, RegExp, () => string]>([
  ['owners: [minimalist]', /^stage review: owners: persona minimalist may hold only read_code, comment, reject_stage$/, () => project(panel(['minimalist']))],
  ['owners: [skeptic, skeptic]', /^stage review: owners must list 1 to 8 different personas$/, () => project(panel(['skeptic', 'skeptic']))],
  ['owners: [skeptic] + check', /^stage review: owners cannot be combined with check, goal, judge or script$/, () => project(panel(['skeptic'], { check: { api: 'true' } }))],
  ['goal without judge', /^stage build: goal and judge are set together$/, () => project(build({ goal: 'the tests pass' }))],
  ['goal holding \\u001b', /^stage build: goal must be 1 to 4000 characters with no control character other than a line feed$/, () => project(build({ goal: 'a\u001bb', judge: 'skeptic' }))],
  ['judge: minimalist', /^stage build: judge: persona minimalist may hold only read_code, comment, reject_stage$/, () => project(build({ goal: 'g', judge: 'minimalist' }))],
  ['owners: [cursor-reader] (agent cursor, read-only)', /^stage review: owners: persona cursor-reader runs cursor, which drover cannot hold to its own directory; use claude, codex or fake$/, () => project(panel(['cursor-reader']), 'cursor')],
  ['judge: opencode-reader', /^stage build: judge: persona opencode-reader runs opencode, which drover cannot hold to its own directory; use claude, codex or fake$/, () => project(build({ goal: 'g', judge: 'opencode-reader' }), 'opencode')],
  ['review.brief: cursor-reader', /^review\.brief: persona cursor-reader runs cursor, which drover cannot hold to its own directory; use claude, codex or fake$/, () => project({ review: { owners: ['skeptic'], brief: 'cursor-reader' } }, 'cursor')],
  ['pr owner: cursor-reader', /^stage pr: owner: persona cursor-reader runs cursor, which drover cannot hold to its own directory; use claude, codex or fake$/, () => project(withStage('pr', s => ({ ...s, owner: 'cursor-reader' })), 'cursor')],
  ['pr without gate', /^stage pr: needs gate: human and a persona owner \(drover pushes only after you approve\)$/, () => project(withStage('pr', ({ gate: _gate, ...s }) => s))],
  ['watch with owner', /^stage watch: is drover's own: it takes on_reject and nothing else$/, () => project({ stages: [...six(), { ...WATCH, owner: 'planner' }] })],
  ['watch without on_reject', /^stage watch: needs on_reject$/, () => project({ stages: [...six(), { id: 'watch' }] })],
  ['watch with no pr stage', /^stage watch: needs a pr stage before it$/, () => project({ stages: [...six().filter(s => s.id !== 'pr'), { id: 'watch', on_reject: 'build' }] })],
  ['watch on_reject: watch', /^stage watch: on_reject must name pr or a stage before it$/, () => project({ stages: [...six(), { id: 'watch', on_reject: 'watch' }] })],
  ['script: ../x.ts', /^stage notify: script file \.\.\/x\.ts is outside the project$/, () => project({ stages: [...six(), { id: 'notify', script: '../x.ts' }] })],
  ['stages and flows', /^stages and flows are both set$/, () => project({ flows: { bug: [stage('build')] } })],
  ['flows: {feature: [...], bug: [...]} without default_flow', /^default_flow is required when flows has more than one entry$/, () => project(twoFlows([stage('build')], { default_flow: undefined }))],
  ['a flow named Reviews', /^flow name Reviews is a name of the board's own \(board, inbox, reviews\)$/, () => project({ stages: undefined, flows: { Reviews: six() } })],
  ['a flow named reviews', /^flow name reviews is a name of the board's own \(board, inbox, reviews\)$/, () => project(twoFlows([stage('build')], { flows: { feature: six(), reviews: [stage('build')] } }))],
  ['a flow named INBOX', /^flow name INBOX is a name of the board's own \(board, inbox, reviews\)$/, () => project({ stages: undefined, flows: { INBOX: six() } })],
  ['a flow named Board', /^flow name Board is a name of the board's own \(board, inbox, reviews\)$/, () => project({ stages: undefined, flows: { Board: six() } })],
  ['a flow named default that is not the default_flow', /^a flow named default must be the default_flow$/, () => project({ stages: undefined, flows: { default: six(), bug: [stage('build')] }, default_flow: 'bug' })],
  ['default_flow: nope', /^default_flow names unknown flow nope$/, () => project(twoFlows([stage('build')], { default_flow: 'nope' }))],
  ['flows: {bug: []}', /^flows must map each flow name to a non-empty list of stages$/, () => project({ stages: undefined, flows: { bug: [] } })],
  ['flow bug with watch and no pr', /^flow bug: stage watch: needs a pr stage before it$/, () => project(twoFlows([stage('build'), { id: 'watch', on_reject: 'build' }]))],
  ['flow bug: review on_reject names a stage only flow feature has', /^flow bug: stage review: on_reject names unknown stage spec$/, () => project(twoFlows([stage('build'), { ...stage('review'), on_reject: 'spec' }]))],
  ['self_audit: yes-please', /^stage build: self_audit must be true or false$/, () => project(build({ self_audit: 'yes-please' }))],
  ['self_audit: true on the human stage', /^stage test: self_audit cannot be set on an owners, human or script-only stage$/, () => project(withStage('test', s => ({ ...s, self_audit: true })))],
  ['resume: maybe', /^resume must be true or false$/, () => project({ resume: 'maybe' })],
  ['limits.billing: {claude: free}', /^limits\.billing must map claude, codex or fake to subscription or api$/, () => project({ limits: { billing: { claude: 'free' } } })],
  ['limits.warn_at: 100', /^limits\.warn_at must be an integer from 1 to 99$/, () => project({ limits: { warn_at: 100 } })],
  // the same rules at their other edges
  ['owners: nine personas', /^stage review: owners must list 1 to 8 different personas$/, () => project(panel(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']))],
  ['owners: []', /^stage review: owners must list 1 to 8 different personas$/, () => project(panel([]))],
  ['owners + script', /^stage review: owners cannot be combined with check, goal, judge or script$/, () => project(panel(['skeptic'], { script: 'scripts/setup.sh' }))],
  ['judge without goal', /^stage build: goal and judge are set together$/, () => project(build({ judge: 'skeptic' }))],
  ['an empty goal', /^stage build: goal must be 1 to 4000 characters/, () => project(build({ goal: '', judge: 'skeptic' }))],
  ['a goal of 4001 characters', /^stage build: goal must be 1 to 4000 characters/, () => project(build({ goal: 'x'.repeat(4001), judge: 'skeptic' }))],
  ['a goal holding a tab', /^stage build: goal must be 1 to 4000 characters/, () => project(build({ goal: 'a\tb', judge: 'skeptic' }))],
  ['review.owners: [opencode-reader]', /^review\.owners: persona opencode-reader runs opencode, which drover cannot hold to its own directory; use claude, codex or fake$/, () => project({ review: { owners: ['opencode-reader'], brief: 'planner' } }, 'opencode')],
  ['review.owners: [skeptic, skeptic]', /^review\.owners must list 1 to 8 different personas$/, () => project({ review: { owners: ['skeptic', 'skeptic'], brief: 'planner' } })],
  ['review without owners', /^review\.owners must list 1 to 8 different personas$/, () => project({ review: { brief: 'planner' } })],
  ['review.brief: ghost', /^review\.brief: unknown persona ghost$/, () => project({ review: { owners: ['skeptic'], brief: 'ghost' } })],
  ['review without brief', /^review\.brief is required$/, () => project({ review: { owners: ['skeptic'] } })],
  ['review.prompt: ../x.md', /^review\.prompt file \.\.\/x\.md is outside the project$/, () => project({ review: { owners: ['skeptic'], brief: 'planner', prompt: '../x.md' } })],
  ['review.brief_prompt: prompts/none.md', /^review\.brief_prompt file prompts\/none\.md not found$/, () => project({ review: { owners: ['skeptic'], brief: 'planner', brief_prompt: 'prompts/none.md' } })],
  ['pr owned by the human', /^stage pr: needs gate: human and a persona owner/, () => project(withStage('pr', () => ({ id: 'pr', owner: 'human', gate: 'human' })))],
  ['pr as a script only', /^stage pr: needs gate: human and a persona owner/, () => project(withStage('pr', () => ({ id: 'pr', script: 'scripts/setup.sh', gate: 'human' })))],
  ['watch with a script', /^stage watch: is drover's own: it takes on_reject and nothing else$/, () => project({ stages: [...six(), { ...WATCH, script: 'scripts/setup.sh' }] })],
  ['watch before pr', /^stage watch: needs a pr stage before it$/, () => project({ stages: [{ id: 'watch', on_reject: 'pr' }, ...six()] })],
  ['watch on_reject: a stage after pr', /^stage watch: on_reject must name pr or a stage before it$/, () => project({ stages: [...six(), { id: 'after', owner: 'planner' }, { id: 'watch', on_reject: 'after' }] })],
  ['flows: a list', /^flows must map each flow name to a non-empty list of stages$/, () => project({ stages: undefined, flows: [six()] })],
  ['flows: {}', /^flows must map each flow name to a non-empty list of stages$/, () => project({ stages: undefined, flows: {} })],
  ['a flow name with a slash', /^flow name a\/b must be letters, digits, _ and - only, starting with a letter or digit, at most 64 characters$/, () => project({ stages: undefined, flows: { 'a/b': six() } })],
  ['default_flow: bug with top-level stages', /^default_flow names unknown flow bug$/, () => project({ default_flow: 'bug' })],
  ['a stage twice in one flow', /^flow bug: stage build: duplicate id$/, () => project(twoFlows([stage('build'), stage('build')]))],
  ['flow bug: pr without gate', /^flow bug: stage pr: needs gate: human and a persona owner/, () => project(twoFlows([stage('build'), { id: 'pr', owner: 'planner' }]))],
  ['flow bug: a prompt that is not there', /^flow bug: stage build: prompt file prompts\/none\.md not found$/, () => project(twoFlows([{ ...stage('build'), prompt: 'prompts/none.md' }]))],
  ['one flow in flows keeps its prefix', /^flow only: stage a: unknown persona ghost$/, () => project({ stages: undefined, flows: { only: [{ id: 'a', owner: 'ghost' }] } })],
  ['self_audit: false on a panel', /^stage review: self_audit cannot be set on an owners, human or script-only stage$/, () => project(panel(['skeptic'], { self_audit: false }))],
  ['self_audit on a script-only stage', /^stage notify: self_audit cannot be set on an owners, human or script-only stage$/, () => project({ stages: [...six(), { id: 'notify', script: 'scripts/setup.sh', self_audit: true }] })],
  ['resume: 1', /^resume must be true or false$/, () => project({ resume: 1 })],
  ['limits.billing: a list', /^limits\.billing must map claude, codex or fake to subscription or api$/, () => project({ limits: { billing: ['api'] } })],
  ['limits.billing: {cursor: api}', /^limits\.billing must map claude, codex or fake to subscription or api$/, () => project({ limits: { billing: { cursor: 'api' } } })],
  ['limits.warn_at: 0', /^limits\.warn_at must be an integer from 1 to 99$/, () => project({ limits: { warn_at: 0 } })],
  ['limits.warn_at: 50.5', /^limits\.warn_at must be an integer from 1 to 99$/, () => project({ limits: { warn_at: 50.5 } })],
  ['limits.limit_probe_min: 0', /^limits\.limit_probe_min must be a positive integer$/, () => project({ limits: { limit_probe_min: 0 } })],
])('%s is refused', (_change, pattern, make) => {
  let thrown: unknown;
  try { loadProject(make()); } catch (e) { thrown = e; }
  expect(thrown).toBeInstanceOf(ConfigError);
  expect((thrown as ConfigError).problems.filter(p => pattern.test(p))).toHaveLength(1);
});

test('a goal with a line feed is accepted', () => {
  const dirWithGoal = (goal: string) => project(build({ goal, judge: 'skeptic' }));
  expect(loadProject(dirWithGoal('first line\nsecond line')).stages[2]!.goal).toBe('first line\nsecond line');
  expect(loadProject(dirWithGoal('x'.repeat(4000))).stages[2]!.judge).toBe('skeptic');
});

test('a script is snapshot with the config', () => {
  const dir = project({ stages: [...six(), { id: 'notify', script: 'scripts/notify.ts' }] });
  writeFileSync(join(dir, 'scripts/notify.ts'), 'console.log("told"); process.exit(0);\n');
  const c = loadProject(dir);
  expect(c.prompts['scripts/notify.ts']).toContain('process.exit');
  expect(c.stages[6]).toMatchObject({ id: 'notify', script: 'scripts/notify.ts', selfAudit: false });
});

test('the review block is parsed', () => {
  const dir = project({ review: { owners: ['skeptic'], prompt: 'prompts/review.md', brief: 'planner', brief_prompt: 'prompts/review-brief.md' } });
  writeFileSync(join(dir, 'prompts/review-brief.md'), 'Write the brief.\n');
  const c = loadProject(dir);
  expect(c.review).toEqual({ owners: ['skeptic'], prompt: 'prompts/review.md', brief: 'planner', briefPrompt: 'prompts/review-brief.md', remember: undefined });
  expect(c.prompts['prompts/review-brief.md']).toBe('Write the brief.\n');
  expect(loadProject(FIXTURE).review).toBeUndefined();
  expect(loadProject(kept({ review: { owners: ['skeptic'], brief: 'planner', remember: 'keeper' } })).review).toEqual({ owners: ['skeptic'], brief: 'planner', remember: 'keeper' });
});

test('a panel, a judged stage and a watch stage load', () => {
  const c = loadProject(project({ stages: [...panel(['skeptic', 'codex-reader']).stages.map(s => (s.id === 'build' ? { ...s, goal: 'g', judge: 'skeptic' } : s)), WATCH] }, 'codex'));
  expect(c.stages[3]).toMatchObject({ id: 'review', owners: ['skeptic', 'codex-reader'], selfAudit: false });
  expect(c.stages[2]).toMatchObject({ goal: 'g', judge: 'skeptic' });
  expect(c.stages[6]).toEqual({ id: 'watch', onReject: 'pr', maxAttempts: 3, timeoutMin: 60, selfAudit: false });
  expect(loadProject(project({ stages: [...six(), { id: 'watch', on_reject: 'build' }] })).stages[6]!.onReject).toBe('build');
});

test('top-level stages are one flow named default', () => {
  const c = loadProject(FIXTURE);
  expect(Object.keys(c.flows)).toEqual(['default']); expect(c.defaultFlow).toBe('default'); expect(c.flows.default).toEqual(c.stages);
  expect(loadProject(project({ default_flow: 'default' })).defaultFlow).toBe('default');
});

test('flows are parsed, stages is the default flow, and flowConfig keeps one', () => {
  const dir = project(twoFlows([stage('build'), { ...stage('review'), on_reject: 'build' }, stage('pr')]));
  const c = loadProject(dir);
  expect(c.stages.map(s => s.id)).toEqual(['intake', 'spec', 'build', 'review', 'test', 'pr']);
  expect(Object.keys(c.flows)).toEqual(['feature', 'bug']); expect(c.defaultFlow).toBe('feature'); expect(c.flows.feature).toEqual(c.stages);
  expect(flowConfig(c, 'bug')).toMatchObject({ name: 'shop', defaultFlow: 'bug', stages: [{ id: 'build' }, { id: 'review' }, { id: 'pr' }] });
  expect(Object.keys(flowConfig(c, 'bug')!.flows)).toEqual(['bug']); expect(flowConfig(c, 'nope')).toBeNull();
  expect(flowConfig(c, 'bug')!.flows.bug).toEqual(flowConfig(c, 'bug')!.stages);
  expect(flowConfig(c, 'constructor')).toBeNull();
  expect(c.flows.feature).toHaveLength(6); // flowConfig changed nothing of the config it was given
});

test('a flow named default may be the default_flow', () => {
  expect(loadProject(project({ stages: undefined, flows: { default: six(), bug: [stage('build')] }, default_flow: 'default' })).defaultFlow).toBe('default');
  expect(loadProject(project({ stages: undefined, flows: { default: six() } })).defaultFlow).toBe('default');
});

test('one flow needs no default_flow', () => {
  const c = loadProject(project({ stages: undefined, flows: { only: six() } }));
  expect(c.defaultFlow).toBe('only'); expect(c.stages).toEqual(c.flows.only!);
});

test('self_audit defaults to on for a persona that edits code and off otherwise', () => {
  const byId = Object.fromEntries(loadProject(FIXTURE).stages.map(s => [s.id, s.selfAudit]));
  expect(byId).toMatchObject({ intake: false, spec: false, build: true, review: false, test: false, pr: false }); // minimalist holds edit_code
  const given = (id: string, v: boolean) => loadProject(project(withStage(id, s => ({ ...s, self_audit: v })))).stages.find(s => s.id === id)!.selfAudit;
  expect([given('build', false), given('build', true), given('spec', true), given('spec', false)]).toEqual([false, true, true, false]);
});

test('audience marks a gated or human stage; absent it is not set', () => {
  const byId = (o: Record<string, unknown>) => Object.fromEntries(loadProject(project(o)).stages.map(s => [s.id, s.audience]));
  expect(Object.values(byId({ stages: six() })).every(a => a === undefined)).toBe(true);
  const both = { stages: six().map(s => (s.id === 'spec' ? { ...s, audience: 'design' } : s.id === 'test' ? { ...s, audience: 'product' } : s)) };
  expect(byId(both)).toMatchObject({ spec: 'design', test: 'product', build: undefined });
  expect(byId({ stages: six().map(s => (s.id === 'pr' ? { ...s, audience: 'engineering' } : s)) }).pr).toBe('engineering');
});

test('an audience outside the three, or on a stage with no human gate or owner, is refused', () => {
  const VALUES = 'audience must be product, design or engineering';
  const WHERE = 'audience needs gate: human or a human owner';
  expect(problemsOf(project(withStage('spec', s => ({ ...s, audience: 'sales' }))))).toEqual([`stage spec: ${VALUES}`]);
  expect(problemsOf(project(withStage('test', s => ({ ...s, audience: ['product'] }))))).toEqual([`stage test: ${VALUES}`]);
  expect(problemsOf(project(build({ audience: 'product' })))).toEqual([`stage build: ${WHERE}`]);
  expect(problemsOf(project({ stages: [...six(), { ...WATCH, audience: 'product' }] }))).toEqual([
    "stage watch: is drover's own: it takes on_reject and nothing else",
  ]);
  expect(problemsOf(project(twoFlows([{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', audience: 'design' }]))))
    .toEqual([`flow bug: stage build: ${WHERE}`]);
});

test('resume and the limit keys have their defaults', () => {
  const c = loadProject(FIXTURE);
  expect(c.resume).toBe(true);
  expect(c.limits).toMatchObject({ billing: { claude: 'subscription', codex: 'subscription', fake: 'subscription' }, warnAt: 80, limitProbeMin: 30 });
});

test('resume and the limit keys take what the project gives', () => {
  const c = loadProject(project({ resume: false, limits: { billing: { claude: 'api', fake: 'api' }, warn_at: 99, limit_probe_min: 5 } }));
  expect(c.resume).toBe(false);
  expect(c.limits).toMatchObject({ maxAgents: 8, billing: { claude: 'api', codex: 'subscription', fake: 'api' }, warnAt: 99, limitProbeMin: 5 });
  expect(loadProject(project({ limits: { warn_at: 1 } })).limits.warnAt).toBe(1);
});


// ---- plan 5: the vault block, the remember stage, write_vault ----

/** A temp project with a persona that holds `write_vault` (`keeper`) and the prompt of a remember stage. */
function kept(overrides: Record<string, unknown>): string {
  const root = project(overrides);
  writeFileSync(join(root, 'personas/keeper.md'), '---\nagent: fake\ncan: [read_code, write_vault]\n---\nKeeps the vault.\n');
  writeFileSync(join(root, 'prompts/remember.md'), 'Remember.\n');
  return root;
}
/** A temp folder outside every project, removed after the test. */
const outsideDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'drover-vault-'));
  dirs.push(dir);
  return dir;
};
const REMEMBER = { id: 'remember', owner: 'keeper', prompt: 'prompts/remember.md' };
const OUTSIDE = 'vault.path must lie outside the project folder, its repos and drover\'s state folder, and hold none of them';
const HELD = 'holds write_vault, which only a remember stage\'s owner may hold';

test('a remember stage is drover\'s own and keeps its persona as keeper', () => {
  const vault = outsideDir();
  const c = loadProject(kept({ vault: { path: vault }, stages: [...six(), REMEMBER] }));
  expect(c.stages.at(-1)).toMatchObject({ id: 'remember', keeper: 'keeper', prompt: 'prompts/remember.md', maxAttempts: 1, timeoutMin: 20, selfAudit: false });
  expect(c.stages.at(-1)!.owner).toBeUndefined(); expect(c.vault).toEqual({ path: vault });
  expect(c.prompts['prompts/remember.md']).toBe('Remember.\n');
  expect(loadProject(kept({ stages: [...six(), { ...REMEMBER, timeout: 5 }, WATCH] })).stages.at(-2)).toMatchObject({ id: 'remember', timeoutMin: 5 });
});

test.each([
  [{ gate: 'human' }, 'stage remember: is drover\'s own: it takes owner, prompt and timeout and nothing else'],
  [{ max_attempts: 2 }, 'stage remember: is drover\'s own: it takes owner, prompt and timeout and nothing else'],
  [{ self_audit: false }, 'stage remember: is drover\'s own: it takes owner, prompt and timeout and nothing else'],
  [{ audience: 'product' }, 'stage remember: is drover\'s own: it takes owner, prompt and timeout and nothing else'],
  [{ owner: 'planner' }, 'stage remember: needs an owner that holds write_vault'],
  [{ owner: 'human' }, 'stage remember: needs an owner that holds write_vault'],
  [{ owner: undefined }, 'stage remember: needs an owner that holds write_vault'],
])('remember with %j is refused', (over, problem) => {
  expect(problemsOf(kept({ stages: [...six(), { ...REMEMBER, ...over }] }))).toContain(problem);
});

test('remember anywhere but right after pr is refused', () => {
  const [intake, pr] = [stage('intake'), stage('pr')];
  expect(problemsOf(kept({ stages: [intake, REMEMBER, pr] }))).toContain('stage remember: must come right after pr');
  expect(problemsOf(kept({ stages: [REMEMBER, ...six()] }))).toContain('stage remember: must come right after pr');
  expect(problemsOf(kept({ stages: [...six(), WATCH, REMEMBER] }))).toContain('stage remember: must come right after pr');
  expect(problemsOf(kept(twoFlows([intake, REMEMBER, pr])))).toContain('flow bug: stage remember: must come right after pr');
});

test('write_vault is the remember owner\'s alone', () => {
  expect(problemsOf(kept(build({ owner: 'keeper' })))).toContain(`stage build: persona keeper ${HELD}`);
  expect(problemsOf(kept(twoFlows(build({ owner: 'keeper' }).stages)))).toContain(`flow bug: stage build: persona keeper ${HELD}`);
  expect(problemsOf(kept(panel(['skeptic', 'keeper'])))).toContain(`stage review: owners: persona keeper ${HELD}`);
  expect(problemsOf(kept(build({ goal: 'g', judge: 'keeper' })))).toContain(`stage build: judge: persona keeper ${HELD}`);
  expect(problemsOf(kept({ supervisor: 'keeper' }))).toContain(`supervisor: persona keeper ${HELD}`);
  expect(problemsOf(kept({ review: { owners: ['keeper'], brief: 'keeper' } }))).toEqual(expect.arrayContaining([`review.owners: persona keeper ${HELD}`, `review.brief: persona keeper ${HELD}`]));

  const root = kept({});
  writeFileSync(join(root, 'personas/k2.md'), '---\nagent: fake\ncan: [read_code, write_vault, edit_code]\n---\n');
  expect(problemsOf(root)).toContain('persona k2: write_vault goes with read_code and comment only');
  expect(() => parsePersona('k3', '---\nagent: claude\ncan: [write_vault, comment, read_code]\n---\n')).not.toThrow();
  expect(() => parsePersona('k4', '---\nagent: claude\ncan: [write_vault, reject_stage]\n---\n')).toThrow('persona k4: write_vault goes with read_code and comment only');

  expect(problemsOf(kept({ review: { owners: ['skeptic'], brief: 'planner', remember: 'planner' } }))).toContain('review.remember: persona planner must hold write_vault');
  expect(problemsOf(kept({ review: { owners: ['skeptic'], brief: 'planner', remember: 'ghost' } }))).toEqual(['review.remember: unknown persona ghost']);
  expect(loadProject(kept({ review: { owners: ['skeptic'], brief: 'planner', remember: 'keeper' } })).review!.remember).toBe('keeper');
});

test.each<[string, (root: string) => string]>([
  ['relative (it resolves inside the project folder)', () => 'vault/x'],
  ['the project folder', root => root],
  ['a folder inside a repo', root => join(root, 'repos/api', 'notes')],
  ['a folder that holds the project', root => dirname(root)],
  ['drover\'s state folder', () => process.env.DROVER_STATE_DIR!],
  ['a folder inside drover\'s state folder', () => join(process.env.DROVER_STATE_DIR!, 'tickets')],
])('vault.path that is %s is refused', (_n, path) => {
  const savedState = process.env.DROVER_STATE_DIR;
  process.env.DROVER_STATE_DIR = join(outsideDir(), 'state');
  try {
    const root = project({});
    writeFileSync(join(root, 'drover.yaml'), readFileSync(join(root, 'drover.yaml'), 'utf8') + `vault:\n  path: ${JSON.stringify(path(root))}\n`);
    expect(() => loadProject(root)).toThrow(OUTSIDE);
  } finally {
    if (savedState === undefined) delete process.env.DROVER_STATE_DIR; else process.env.DROVER_STATE_DIR = savedState;
  }
});

test('a vault path with an odd character is refused', () => expect(() => loadProject(project({ vault: { path: join(outsideDir(), 'my$vault') } }))).toThrow('vault.path holds a character other than'));
test('a vault folder that does not exist still loads', () => {
  const tmp = outsideDir();
  expect(loadProject(project({ vault: { path: join(tmp, 'not-there') } })).vault!.path).toBe(join(tmp, 'not-there'));
});

test('on_reject cannot name the remember stage', () => {
  const stages = [...six(), REMEMBER, { id: 'after', owner: 'planner', on_reject: 'remember' }];
  expect(problemsOf(kept({ stages }))).toEqual(['stage after: on_reject cannot name remember: nothing is sent back to the stage that keeps the vault']);
  expect(problemsOf(kept(twoFlows(stages)))).toEqual(['flow bug: stage after: on_reject cannot name remember: nothing is sent back to the stage that keeps the vault']);
});

// ---- plan 5, Task 10: a panel before a stage's gate ----

/** The fixture's stages with its spec stage changed by `over`. */
const specWith = (over: Record<string, unknown>) => withStage('spec', s => ({ ...s, ...over }));

test('a panel on a gated persona stage loads', () => {
  expect(loadProject(project(specWith({ panel: ['comprehension', 'readiness'], panel_prompt: 'prompts/spec-review.md' }))).stages.find(s => s.id === 'spec'))
    .toMatchObject({ panel: ['comprehension', 'readiness'], panelPrompt: 'prompts/spec-review.md', owner: 'planner', gate: 'human' });
  expect(loadProject(project(specWith({ panel: ['comprehension'], panel_prompt: 'prompts/spec-review.md' }))).prompts['prompts/spec-review.md']).toBe('Review the spec, not code.\n'); // a ticket takes it with it
  expect(loadProject(project({})).stages.find(s => s.id === 'spec')!.panel).toBeUndefined();
});

test.each<[Record<string, unknown>, string]>([
  [{ panel: ['comprehension'], gate: undefined }, 'stage spec: panel needs a persona owner and gate: human'],
  [{ panel: ['comprehension'], owner: 'human' }, 'stage spec: panel needs a persona owner and gate: human'],
  [{ panel: ['comprehension'], judge: 'skeptic', goal: 'g' }, 'stage spec: panel cannot be combined with owners, goal or judge'],
  [{ panel: [] }, 'stage spec: panel must list 1 to 8 different personas'],
  [{ panel: ['comprehension', 'comprehension'] }, 'stage spec: panel must list 1 to 8 different personas'],
  [{ panel: 'comprehension' }, 'stage spec: panel must list 1 to 8 different personas'],
  [{ panel: ['ghost'] }, 'stage spec: unknown persona ghost'],
  [{ panel: ['minimalist'] }, 'stage spec: panel: persona minimalist may hold only read_code, comment, reject_stage'],
  [{ panel: ['cursor-reader'] }, 'stage spec: panel: persona cursor-reader runs cursor, which drover cannot hold to its own directory; use claude, codex or fake'],
  [{ panel_prompt: 'prompts/spec-review.md' }, 'stage spec: panel_prompt needs panel'],
  [{ panel: ['comprehension'], panel_prompt: 'prompts/none.md' }, 'stage spec: panel_prompt file prompts/none.md not found'],
])('spec with %j is refused', (over, problem) => {
  expect(problemsOf(project(specWith(over), 'cursor'))).toContain(problem);
});

test('a panel on a stage with owners is refused', () => {
  expect(problemsOf(project(panel(['skeptic'], { panel: ['comprehension'], gate: 'human' })))).toContain('stage review: panel cannot be combined with owners, goal or judge');
});

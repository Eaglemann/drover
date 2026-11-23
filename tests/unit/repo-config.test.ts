import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../../src/paths';
import { realGit } from '../../src/engine/git';
import { unsafeConfig } from '../../src/engine/repo-config';
import { createWorktrees } from '../../src/engine/worktrees';
import { loadProject } from '../../src/config/project';
import { IN_TREES } from '../../src/config/vault';
import { checks, setup, teardown, tempProject } from './helpers';
import { isolate, ran, repository, restore, sh, tmp, trap, worktree, write } from './helpers-git';

// Last touch, item 2: an agent writes files in its ticket's worktree. Where the repository's git config names a program by a relative
// path, any git run in that worktree (herdr's, the human's, a prompt's) starts the agent's file outside every sandbox. Such a repo
// starts no ticket.

beforeAll(() => void isolate());
afterAll(restore);
afterEach(teardown);

const TEXT = (repo: string, key: string, why = 'a relative path') => `${repo}: its git config sets ${key} to ${why}, so git run in a ticket's worktree could start a file an agent can write there, outside any sandbox. Give ${key} one program by its name or its absolute path, with plain arguments, or unset it.`;

test('the mechanism, with real git: a relative core.fsmonitor or clean filter runs a file the agent wrote in its worktree', () => {
  for (const config of [['core.fsmonitor', 'tools/run'], ['filter.x.clean', './tools/run']]) {
    const main = repository({ 'a.txt': 'a\n', '.gitattributes': '*.txt filter=x\n' });
    const wt = worktree(main);
    sh(main, 'config', ...config); // set once the worktree is there: herdr's own add would already look for the program
    const mark = join(tmp('drover-rc-marks-'), 'ran');
    trap(join(wt, 'tools/run'), mark, config[0] === 'core.fsmonitor' ? '' : 'cat'); // the agent's file
    write(wt, { 'a.txt': 'b\n' }); // the same size: git must read it, through the filter, to tell
    Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: wt, stdin: 'ignore', timeout: 20_000 });
    expect(ran(mark)).toBe(true);
  }
});

const WORD = 'a command that names a relative path';
const VIA = (name: string) => `a command run through ${name}, which can load a file from the folder it runs in`;
/** The refusal of the first class: what git starts by itself is trusted by name, never by its looks. */
const AUTO = (repo: string, key: string, value: string) => `${repo}: its git config sets ${key} to ${key === 'core.hooksPath' ? 'a hooks folder' : 'a program'} drover does not know as safe (${value}). git starts it by itself in a ticket's worktree, where an agent writes files, so no ticket starts on this repo until you say it is yours to trust. To do that, add this line to drover.yaml under trusted_git_programs:\n  - ${JSON.stringify(value)}\nA trusted program that loads code from the folder it runs in (an interpreter, a build tool) can be made to run files an agent wrote.`;
const at = (main: string) => unsafeConfig(realGit, 'api', { path: main, gitDir: '' }, { trusted: [], trees: [main] });

// H2: the first class is an allow-list. What passes: nothing set, a boolean, an absolute hooks folder outside the project, and git-lfs's own lines.
test.each<[string, string, boolean]>([
  ['core.hooksPath', '.githooks', true], ['core.hooksPath', 'hooks', true], ['core.hooksPath', '/opt/hooks', false], ['core.hooksPath', '~/hooks', false],
  ['core.fsmonitor', 'true', false], ['core.fsmonitor', 'false', false],
  ['core.fsmonitor', 'tools/watch', true], ['core.fsmonitor', '/opt/watch', true], ['core.fsmonitor', 'fsmonitor-watchman', true], ['core.fsmonitor', 'nice sh strip.sh', true],
  ['filter.lfs.clean', 'git-lfs clean -- %f', false], ['filter.lfs.smudge', 'git-lfs smudge -- %f', false], ['filter.lfs.process', 'git-lfs filter-process', false],
  ['filter.lfs.smudge', 'git-lfs smudge --skip -- %f', false], ['filter.lfs.process', 'git-lfs filter-process --skip', false], ['filter.lfs.clean', '  git-lfs   clean -- %f ', false],
  ['filter.off.clean', '', false],
  ['filter.lfs.process', '/usr/local/bin/git-lfs filter-process', true], ['filter.lfs.clean', 'git-lfs clean -- %f; ./x', true],
  ['filter.x.clean', 'cat', true], ['filter.x.clean', 'tools/strip %f', true], ['filter.x.clean', '"./tools/strip" %f', true], ['filter.x.smudge', '../bin/big', true],
  ['filter.x.clean', 'sh tools/strip', true], ['filter.x.clean', 'FOO=1 ./tools/strip', true], ['filter.x.clean', 'exec ./tools/strip', true], ['filter.x.clean', 'cd tools && ./strip', true],
  ['filter.x.clean', 'python3 -m stripmod', true], ['filter.x.clean', '/usr/bin/python3 -m stripmod', true], ['filter.x.clean', '"/opt/py/bin/python3.12" -m nbstripout', true],
  ['filter.x.clean', 'nice sh strip.sh', true], ['filter.x.clean', 'awk -f strip.awk', true], ['filter.x.clean', 'make -s strip', true], ['filter.x.clean', 'timeout 5 sh strip.sh', true],
  ['filter.x.clean', 'npx strip', true], ['filter.x.clean', 'jupyter nbconvert --to=notebook --stdin --stdout', true], ['filter.x.clean', '/usr/local/bin/nbstripout', true],
  ['hook.t.command', './tools/run', true], ['hook.t.command', '/opt/hooks/run', true], ['hook.t.command', 'git-lfs filter-process', false],
])('what git starts by itself: %s = %p is refused: %p', async (key, value, refused) => {
  const main = repository();
  sh(main, 'config', key, value);
  const shown = key === 'core.hooksPath' && value.startsWith('~') ? value.replace('~', process.env.HOME!) : value.trim();
  expect(await at(main)).toBe(refused ? AUTO('api', key, shown) : null);
});

test('a value you listed under trusted_git_programs passes, exactly that value and no other; a hooks folder inside the project never passes unlisted', async () => {
  const main = repository();
  sh(main, 'config', 'filter.nb.clean', '"/opt/py/bin/python3" -m nbstripout');
  const ask = (trusted: string[], trees = [main]) => unsafeConfig(realGit, 'api', { path: main, gitDir: '' }, { trusted, trees });
  expect(await ask(['"/opt/py/bin/python3" -m nbstripout'])).toBeNull();
  expect(await ask(['  "/opt/py/bin/python3" -m nbstripout  '])).toBeNull(); // trimmed
  expect(await ask(['/opt/py/bin/python3 -m nbstripout'])).toBe(AUTO('api', 'filter.nb.clean', '"/opt/py/bin/python3" -m nbstripout'));
  sh(main, 'config', '--unset', 'filter.nb.clean');
  sh(main, 'config', 'core.hooksPath', join(main, 'hooks')); // absolute, and inside the checkout: its files are a ticket's to write
  expect(await ask([])).toBe(AUTO('api', 'core.hooksPath', join(main, 'hooks')));
  expect(await ask([], ['/elsewhere'])).toBeNull();
  expect(await ask([join(main, 'hooks')])).toBeNull();
});

// H4: the daemon's stage commit signs when the config says so, so the signing program is one git starts in the daemon.
test('with commit.gpgsign on, the gpg programs pass only as an absolute path outside the project, or listed', async () => {
  const main = repository();
  const ask = (trusted: string[] = []) => unsafeConfig(realGit, 'api', { path: main, gitDir: '' }, { trusted, trees: [main] });
  sh(main, 'config', 'gpg.program', 'gpg2');
  expect(await ask()).toBeNull(); // not signing: a program only a typed command starts
  sh(main, 'config', 'commit.gpgsign', 'true');
  expect(await ask()).toBe(AUTO('api', 'gpg.program', 'gpg2'));
  expect(await ask(['gpg2'])).toBeNull();
  sh(main, 'config', 'gpg.program', '/opt/homebrew/bin/gpg');
  expect(await ask()).toBeNull();
  sh(main, 'config', 'gpg.program', join(main, 'tools/gpg'));
  expect(await ask()).toBe(AUTO('api', 'gpg.program', join(main, 'tools/gpg')));
  sh(main, 'config', '--unset', 'gpg.program');
  sh(main, 'config', 'gpg.ssh.defaultKeyCommand', 'ssh-add -L');
  expect(await ask()).toBe(AUTO('api', 'gpg.ssh.defaultkeycommand', 'ssh-add -L'));
  sh(main, 'config', 'gpg.ssh.program', '/usr/bin/ssh-keygen');
  expect(await ask(['ssh-add -L'])).toBeNull();
});

test.each<[string, string, string | null]>([
  // Ruling A, the second class: programs only a person's own git command starts (never herdr's status refresh). Refused only for what can
  // start a file of the worktree: a relative path anywhere in the line, and an interpreter or wrapper given no absolute file to run, or `-m`.
  ['diff.x.textconv', './tools/strip', WORD],
  ['diff.x.command', 'tools/run', WORD],
  ['diff.external', './tools/run', WORD],
  ['merge.x.driver', 'tools/merge %O %A %B', WORD],
  ['core.pager', './tools/run', WORD],
  ['core.pager', 'less -FRX', null],
  ['core.pager', 'delta | less', null],
  ['pager.diff', 'tools/pg', WORD],
  ['pager.branch', 'false', null],
  ['core.editor', 'sh -c tools/run', WORD],
  ['core.editor', 'vim', null],
  ['core.editor', 'code --wait', null],
  ['sequence.editor', 'tools/run', WORD],
  ['core.sshCommand', 'tools/ssh -i key', WORD],
  ['core.sshCommand', 'ssh -o BatchMode=yes', null],
  ['credential.helper', '!./tools/run', WORD],
  ['credential.helper', 'osxkeychain', null],
  ['credential.helper', '!/opt/homebrew/bin/gh auth git-credential', null],
  ['credential.helper', '!aws codecommit credential-helper $@', null],
  ['credential.https://example.com.helper', '!tools/run', WORD],
  ['gpg.program', 'tools/gpg', WORD],
  ['gpg.program', '/opt/homebrew/bin/gpg', null],
  ['gpg.ssh.program', './tools/sign', WORD],
  ['alias.st', '!./tools/run', WORD],
  ['alias.st', '!git status -sb', null],
  ['alias.co', 'checkout', null],
  ['alias.lg', '!git log | less', null],
  ['alias.f', '!f() { git log $1; }; f', null],
  ['alias.f', '!f() { ./tools/run "$@"; }; f', WORD],
  ['alias.e', '!FOO=1 git status', null],
  ['alias.x', '!sh tools/x', WORD],
  ['alias.x', '!cd tools && ./x', WORD],
  ['alias.x', '!git log; ../x', WORD],
  ['alias.x', '!python3 -m mod', VIA('python3')],
  ['alias.x', '!python script.py', VIA('python')],
  ['alias.x', '!git status && bash run.sh', VIA('bash')],
  ['alias.x', '!sh /opt/tools/x.sh', null],
  ['alias.x', '!/usr/bin/python3 /opt/tools/x.py --all', null],
  ['alias.x', '!/usr/bin/python3 /opt/tools/x.py -m mod', VIA('python3')],
  ['alias.x', '!env FOO=1 /opt/tools/x', null],
  ['alias.x', '!env node', VIA('env')],
  ['alias.x', '!$HOME/bin/x', null],
  // H3: a path built from where the command runs
  ['alias.x', '!$(pwd)/tools/run', WORD],
  ['alias.x', '!$(git rev-parse --show-toplevel)/tools/run', WORD],
  ['alias.x', '!"$PWD"/tools/run', WORD],
  ['alias.x', '!`pwd`/tools/run', WORD],
  ['alias.x', '!${PWD}/tools/run', WORD],
  ['alias.x', '!"$HOME"/bin/x', WORD],
  ['alias.x', '!${HOME}/bin/x', null],
  ['alias.x', '!"/opt/tools/x" --all', null],
  // M2: a quote between the substitution and the slash; any `${...}` that is not exactly `${HOME}`
  ['alias.x', '!$(pwd)"/tools/run"', WORD],
  ['alias.x', '!${PWD:-x}/tools/run', WORD],
  ['alias.x', '!${PWD%x}/tools/run', WORD],
  ['alias.x', '!${HOME:-/tmp}/bin/x', WORD],
  ['alias.x', '!$PWD"/tools/run"', WORD],
  ['alias.x', '!source env.sh', VIA('source')],
  ['alias.x', '!source /opt/env.sh', null],
  // H4: more keys of this class
  ['core.askPass', './tools/ask', WORD], ['trailer.sign.command', 'tools/sign', WORD], ['trailer.sign.cmd', 'tools/sign', WORD], ['interactive.diffFilter', 'tools/df', WORD],
  ['difftool.x.cmd', './tools/dt "$LOCAL" "$REMOTE"', WORD], ['mergetool.x.cmd', 'tools/mt', WORD], ['sendemail.sendmailCmd', './tools/mail', WORD],
  ['core.gitProxy', './tools/proxy', WORD], ['core.alternateRefsCommand', 'tools/refs', WORD], ['uploadpack.packObjectsHook', './tools/pack', WORD],
  ['difftool.x.cmd', 'opendiff "$LOCAL" "$REMOTE"', null], ['interactive.diffFilter', 'delta --color-only', null], ['gpg.ssh.defaultKeyCommand', 'ssh-add -L', null],
])('what only a typed command starts: %s = %p: %p', async (key, value, why) => {
  const main = repository();
  sh(main, 'config', key, value);
  const lower = key.split('.').map((part, i, all) => (i === 0 || i === all.length - 1 ? part.toLowerCase() : part)).join('.'); // as git lists a key: section and name in lower case
  expect(await at(main)).toBe(why === null ? null : TEXT('api', lower, why));
});

test('a repository git cannot read is refused too', async () => {
  expect(await unsafeConfig(realGit, 'api', { path: tmp('drover-rc-none-'), gitDir: '' }, { trusted: [], trees: [] })).toBe('api: drover cannot read its git config (is it a git repository?), so it cannot tell whether git would start a file from a ticket\'s worktree.');
});

test('a ticket is not started on such a repo, and project add warns with the same text', async () => {
  const env = await setup();
  const bad = AUTO('web', 'core.fsmonitor', 'tools/watch');
  env.git.programs = async co => (co.path.endsWith('/web') ? { hooksPath: null, fsmonitor: 'tools/watch', filters: [], others: [], hooks: [], signs: false } : { hooksPath: null, fsmonitor: null, filters: [], others: [], hooks: [], signs: false });
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await expect(env.engine.startTicket('S-1')).rejects.toMatchObject({ code: 'unsafe_repo_config', message: bad });
  expect(env.repo.getTicket('S-1')).toMatchObject({ state: 'new', config: null });
  expect(env.herdr.calls.filter(c => c.method === 'createWorktree')).toEqual([]);
  expect(await env.engine.repoWarnings(env.projectRoot)).toEqual([bad]);
  env.git.programs = async () => ({ hooksPath: '/opt/hooks', fsmonitor: null, filters: [], others: [], hooks: [], signs: false });
  expect(await env.engine.repoWarnings(env.projectRoot)).toEqual([]);
  await env.engine.startTicket('S-1');
  expect(env.repo.getTicket('S-1')!.state).not.toBe('new');
});

test('the config is read once more as each new worktree sees it: a relative path found only there fails the ticket before any agent starts', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  // As a conditional include does: nothing in the main checkout, a relative hooks folder in the worktree.
  env.git.programs = async co => ({ hooksPath: co.gitDir === '' ? null : '.githooks', fsmonitor: null, filters: [], others: [], hooks: [], signs: false });
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.runsFor('S-1')).toEqual([]);
  expect(env.repo.openAsks().find(a => a.kind === 'failed')!.body).toBe(AUTO('api', 'core.hooksPath', '.githooks'));
  expect(env.herdr.calls.filter(c => c.method === 'startAgent' || c.method === 'runInPane')).toEqual([]);
  void createWorktrees;
});

// G2, the tripwire: before a stage's check, and before herdr is asked to open a worktree, the daemon looks at each worktree's `.git`.
test('a worktree whose .git is not the file drover made it with fails the ticket before its check runs, with the reason', async () => {
  const ran = checks();
  const env = await setup({ stages: [{ id: 'build', owner: 'minimalist', prompt: 'prompts/build.md', check: { api: 'true' }, self_audit: false }] }, ran);
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  const run = env.repo.runsFor('S-1').at(-1)!;
  env.git.pointerIntact = async (_main, path) => !path.includes(env.repo.worktreesFor('S-1').find(w => w.repo === 'api')!.path);
  await env.engine.agentDone({ runId: run.id }, { status: 'pass', summary: 'x' });
  await env.engine.idle();
  expect(ran.calls).toEqual([]);
  expect(env.repo.getRun(run.id)!.state).toBe('failed');
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.openAsks().find(a => a.kind === 'failed')!.body).toBe("api: the .git file of its worktree is not the one drover made the worktree with (changed, replaced or gone), so git run there could be led to a git directory of an agent's making. drover runs nothing more on this ticket: look at the worktree before you retry.");
});

// G4: a worktree whose git directory cannot be found cannot be asked what git would run there: it is refused, not passed.
test('a new worktree whose git directory cannot be found fails the ticket', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  env.git.gitDir = async () => null;
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  expect(env.repo.getTicket('S-1')!.state).toBe('failed');
  expect(env.repo.runsFor('S-1')).toEqual([]);
  expect(env.repo.openAsks().find(a => a.kind === 'failed')!.body).toBe("api: drover cannot find the git directory of its new worktree, so it cannot tell whether git would start a file from that worktree.");
});

// H2: `trusted_git_programs` in drover.yaml is the human's own list; the ticket's snapshot keeps it.
test('a program listed in drover.yaml starts tickets; the list must be strings; an old snapshot has none', async () => {
  expect(loadProject(tempProject({ trusted_git_programs: [' nbstripout '] })).trustedGitPrograms).toEqual([' nbstripout ']);
  expect(loadProject(tempProject()).trustedGitPrograms).toEqual([]);
  expect(() => loadProject(tempProject({ trusted_git_programs: 'nbstripout' }))).toThrow('trusted_git_programs must be a list of strings');
  const programs = async () => ({ hooksPath: null, fsmonitor: null, filters: [{ key: 'filter.nb.clean', command: 'nbstripout' }], others: [], hooks: [], signs: false });
  const refused = await setup();
  refused.git.programs = programs;
  await refused.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await expect(refused.engine.startTicket('S-1')).rejects.toMatchObject({ code: 'unsafe_repo_config', message: AUTO('api', 'filter.nb.clean', 'nbstripout') });
  const env = await setup({ trusted_git_programs: ['nbstripout'] });
  env.git.programs = programs;
  await env.engine.addTicket({ project: 'shop', key: 'S-2', title: 'T', body: 'B' });
  await env.engine.startTicket('S-2');
  await env.engine.idle();
  expect(env.repo.getTicket('S-2')).toMatchObject({ state: 'active', config: { trustedGitPrograms: ['nbstripout'] } });
});

// M1: "outside the project's trees" is asked of real paths, and a tree is every main checkout, every worktree and what does not exist yet under one.
test('a hooks folder or a gpg program that leads into a checkout by another spelling is inside it', async () => {
  const root = tmp('drover-rc-trees-');
  const main = join(root, 'main');
  const other = join(root, 'other');
  const wt = join(root, 'wt', 'S-9');
  for (const dir of [main, other, wt, join(main, '.githooks')]) mkdirSync(dir, { recursive: true });
  symlinkSync(join(main, '.githooks'), join(other, 'link'));
  const programs = (value: string, gpg = false) => async () => ({
    hooksPath: gpg ? null : value, fsmonitor: null, filters: [], hooks: [], signs: gpg, others: gpg ? [{ key: 'gpg.program', command: value }] : [],
  });
  const ask = (value: string, gpg = false) => unsafeConfig({ programs: programs(value, gpg) }, 'api', { path: main, gitDir: '' }, { trusted: [], trees: [main, wt] });
  const inside = [`${root}/other/../main/.githooks`, `${root}//main/.githooks`, join(other, 'link'), join(other, 'link', 'x'), join(main, 'not', 'there', 'yet'), join(wt, 'tools'), main.toUpperCase()];
  for (const gpg of [false, true]) {
    for (const value of inside) expect(await ask(value, gpg)).not.toBeNull();
    for (const value of [join(other, 'hooks'), '/opt/hooks', `${root}/mainly`]) expect(await ask(value, gpg)).toBeNull();
  }
});

test('every ticket\'s worktree and drover\'s own review folder count as trees at a ticket\'s start', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  const theirs = env.repo.worktreesFor('S-1')[0]!.path; // another ticket's worktree
  for (const inside of [join(theirs, 'hooks'), join(`${stateDir()}-worktrees`, 'x-pr-1', 'api', 'hooks')]) {
    env.git.programs = async () => ({ hooksPath: inside, fsmonitor: null, filters: [], others: [], hooks: [], signs: false });
    await env.engine.addTicket({ project: 'shop', key: `S-${inside.length}`, title: 'T', body: 'B' });
    await expect(env.engine.startTicket(`S-${inside.length}`)).rejects.toMatchObject({ code: 'unsafe_repo_config' });
  }
});

test('a vault in or over a worktree drover recorded starts no ticket, and project add warns with the same text', async () => {
  const env = await setup();
  await env.engine.addTicket({ project: 'shop', key: 'S-1', title: 'T', body: 'B' });
  await env.engine.startTicket('S-1');
  await env.engine.idle();
  const theirs = join(tmp('drover-rc-wt-'), 'S-1', 'api'); // another ticket's worktree, in a folder that is neither the project's nor the state's
  env.repo.upsertWorktree({ ...env.repo.worktreesFor('S-1')[0]!, path: theirs });
  const file = join(env.projectRoot, 'drover.yaml');
  const yaml = readFileSync(file, 'utf8');
  const vaultAt = (path: string) => writeFileSync(file, `${yaml}vault:\n  path: ${JSON.stringify(path)}\n`);
  let n = 1;
  for (const path of [theirs, join(theirs, 'notes'), join(theirs, '..')]) {
    vaultAt(path);
    expect(await env.engine.repoWarnings(env.projectRoot)).toEqual([IN_TREES]);
    await env.engine.addTicket({ project: 'shop', key: `S-${++n}`, title: 'T', body: 'B' });
    await expect(env.engine.startTicket(`S-${n}`)).rejects.toMatchObject({ name: 'ConfigError', problems: [IN_TREES] });
    expect(env.repo.getTicket(`S-${n}`)).toMatchObject({ state: 'new', config: null });
  }
  vaultAt(tmp('drover-rc-vault-'));
  expect(await env.engine.repoWarnings(env.projectRoot)).toEqual([]);
  await env.engine.startTicket(`S-${n}`);
  expect(env.repo.getTicket(`S-${n}`)!.state).not.toBe('new');
});

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Action } from '../../src/policy/actions';
import type { RunPolicy } from '../../src/policy/evaluate';
import type { SecretFile } from '../../src/policy/never';

const DEFAULT_ASK_FIRST: Record<string, string[]> = {
  data_model: ['**/migrations/**', '**/schema.*', '**/models/**', '**/entities/**'],
  dependencies: ['**/package.json', '**/Cargo.toml', '**/go.mod', '**/pyproject.toml'],
  contracts: ['**/openapi.*', '**/*.proto', '**/contracts/**'],
  infra: ['.github/**', '**/Dockerfile*', '**/infra/**', '**/auth/**'],
  architecture: ['ARCHITECTURE.md', 'docs/decisions/**', '.dependency-cruiser.*', '.importlinter'],
};

/**
 * A project on disk, all paths real: one worktree (repo `api`), a state directory with a ticket
 * and its run directory, the project config folder, a folder that is none of these, and a second
 * spelling of the whole place through a symlink.
 */
export function layout(apart = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'drover-policy-')));
  const alias = `${root}-alias`;
  symlinkSync(root, alias);
  // `apart`: the worktree and drover's folder do not share the folder above them, as on a real machine (`..` of the worktree holds no state)
  const wt = join(root, apart ? 'wts/api' : 'wt');
  const stateDir = join(root, apart ? 'hm/state/drover' : 'state');
  const ticketDir = join(stateDir, 'tickets', 'S-1');
  const runDir = join(ticketDir, '01-build');
  const projectRoot = join(root, 'project');
  const outsideDir = join(root, apart ? 'wts/outside' : 'outside');
  const cli = join(stateDir, 'runs', '9', 'drover');
  const file = (path: string, text = 'x') => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  for (const f of ['src/a.ts', 'src/a.test.ts', 'package.json', '.env', '.env.example', 'CLAUDE.md', 'node_modules/x/index.js',
    'config/dev.pem', 'docs/decisions/0001.md', 'tests/b.test.ts', '.git']) file(join(wt, f));
  for (const f of ['human.key', 'drover.db', 'runs/9/drover', 'tickets/OTHER/ticket.md', 'tickets/S-1/ticket.md',
    'tickets/S-1/scope.json', 'tickets/S-1/notes/feedback.md', 'tickets/S-1/01-build/notes.txt', 'tickets/S-1/repos.json', 'tickets/S-1/worktrees.txt',
    'tickets/S-1/notes/01-01-check.txt', 'tickets/S-1/feedback/01-build.md', 'tickets/S-1/results/00-intake.json', 'tickets/S-1/scopes/01-spec.json', 'tickets/S-1/00-intake/a.md',
    'tickets/S-1/00-intake/deep/b.md', 'tickets/S-1/02-review/a.md', 'tickets/S-1/fake.json', 'tickets/OTHER/notes/x.txt']) file(join(stateDir, f));
  for (const f of ['drover.yaml', 'personas/minimalist.md', 'prompts/build.md', 'scripts/setup.sh']) file(join(projectRoot, f));
  file(join(outsideDir, 'f.txt'));

  /** What the daemon would have found in the worktree when the run started: a `.env` git ignores, as is usual, and a key that is checked in. */
  const secretFiles: SecretFile[] = [{ path: join(wt, '.env'), ignored: true }, { path: join(wt, 'config/dev.pem'), ignored: false }];
  /** The builder persona's policy for this run. */
  const policy = (over: Partial<RunPolicy> = {}): RunPolicy => ({
    agent: 'claude', can: ['read_code', 'edit_code', 'run_tests'], cli, cwd: wt, stateDir, ticketDir, runDir, projectRoot,
    worktrees: [{ repo: 'api', path: wt }], fence: { api: ['src', 'package.json'] }, askFirst: DEFAULT_ASK_FIRST, approved: [],
    neverAutoExtra: [], grants: [], overBudget: false, secretFiles, ...over,
  });
  return {
    root, wt, stateDir, ticketDir, runDir, projectRoot, outsideDir, cli, policy, file, secretFiles,
    ctx: { cwd: wt, worktrees: [wt], runDir, projectRoot, extra: [] as string[], secretFiles: secretFiles as SecretFile[] | null },
    /** The same place, spelled through the symlink. */
    unreal: (path: string): string => alias + path.slice(root.length),
    write: (rel: string, remove?: boolean): Action => (remove ? { kind: 'write', path: join(wt, rel), remove } : { kind: 'write', path: join(wt, rel) }),
    remove: () => {
      rmSync(alias, { force: true });
      rmSync(root, { recursive: true, force: true });
    },
  };
}

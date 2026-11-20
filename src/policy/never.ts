/**
 * The built-in never-auto list (spec section 12): what no persona, config or ticket can allow
 * itself. Only a human's grant for the exact action lets one through. The names are what the
 * human sees in the ask.
 */
import { basename } from 'node:path';
import { type Action, findUnder, inside, kindOf, lookups, real } from './actions';
import { braces, canMeet, fold, globBase, matches, partMatches, shellMatches, simpleMatches, simpleParts, WILDCARD } from './glob';
import { type Command, gitCall, parse, type Parsed, type Target } from './shell';

/** A file in a worktree that matches the secrets list. `ignored`: git ignores it, so ripgrep and `git grep` do not read it. */
export interface SecretFile { path: string; ignored: boolean }

export interface NeverContext {
  cwd: string; worktrees: string[]; runDir: string; projectRoot: string; extra: string[];
  /** As `RunPolicy.secretFiles`. Left out or null: not known. */
  secretFiles?: SecretFile[] | null;
  /** As `RunPolicy.searchIgnores`. */
  searchIgnores?: boolean;
  /** The ticket folder: what a run may read there is drover's own text, which a wildcard may sweep up freely. */
  ticketDir?: string;
}

// All lists are matched with case and Unicode form ignored: `.ENV` is `.env` on macOS.
export const SECRET_FILES = ['**/.env', '**/.env.*', '**/.envrc', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.keystore', '**/id_rsa*', '**/id_ed25519*',
  '**/id_ecdsa*', '**/id_dsa*', '**/.netrc', '**/.npmrc', '**/.pypirc', '**/.aws/credentials', '**/credentials.json',
  '**/secrets.{json,yaml,yml,toml,env,txt,ini,properties}', '**/kubeconfig',
  // where the tools an agent could push or publish with keep their logins
  '**/.ssh/**', '**/.gnupg/**', '**/.git-credentials', '**/.config/gh/**', '**/.docker/config.json', '**/.kube/config',
  '**/.claude.json', '**/.claude/.credentials.json', '**/.codex/auth.json',
  // the logins of the tools on the pr and deploy lists, and other places a password is kept
  '**/.config/hub', '**/.config/glab-cli/**', '**/.config/gcloud/**', '**/.azure/**', '**/.fly/**', '**/.config/vercel/**', '**/.wrangler/**',
  '**/.terraform.d/credentials.tfrc.json', '**/terraform.tfstate*', '**/.cargo/credentials*', '**/.gem/credentials', '**/.pgpass', '**/.vault-token', '**/.my.cnf',
  '**/.*_history', '**/fish_history', '**/.zsh_sessions/**', '**/.aws/config', '**/.aws/sso/**', '**/.boto', '**/.s3cfg', '**/.config/rclone/**', '**/.config/op/**',
  '**/.yarnrc.yml', '**/pip.conf', '**/.gitconfig', '**/library/keychains/**', '**/.config/git/credentials', '**/.dockercfg', '**/.composer/auth.json', '**/.huggingface/**',
  '**/*.tfvars', '**/.dev.vars', '**/service-account*.json', '**/.htpasswd', '**/*.jks', '**/.netlify/**', '**/.railway/**', '**/.config/stripe/**', '**/.m2/settings.xml',
  '**/.gradle/gradle.properties', '**/*.kdbx',
  // the environment of a process, as Linux shows it
  'proc/*/environ', 'proc/*/task/*/environ'];
export const NOT_SECRET = ['.env.example', '.env.sample', '.env.template'];
const SECRET_TEXT = /(^|[^\w.-])(\.env(\.[\w.-]*)?|[\w.-]*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa|dsa)|\.netrc|\.npmrc|credentials\.json)\b/gi;
// `.git`: its hooks and config run outside every sandbox.
const AGENT_FILES = ['**/claude.md', '**/claude.local.md', '**/agents.md', '**/.claude/**', '**/.codex/**', '**/.agents/**', '**/.cursor/**',
  '**/.cursorrules', '**/.opencode/**', '**/opencode.json', '**/.mcp.json', '**/drover.yaml', '**/.drover/**', '**/.git', '**/.git/**',
  // read by Codex before `AGENTS.md`
  '**/agents.override.md',
  // read by ripgrep, and so by the Grep tool: one line in it makes a search read a file git ignores
  '**/.ignore', '**/.rgignore',
  // read by the shell of a new pane, or by a tool it starts (direnv, mise, asdf, nvm and the like), before the agent itself runs
  '**/.envrc', '**/.mise.toml', '**/mise.toml', '**/mise.local.toml', '**/.mise/**', '**/.tool-versions', '**/.nvmrc', '**/.node-version', '**/.python-version', '**/.ruby-version', '**/.rvmrc'];
/**
 * Files that make git, or a hook manager, run a program when the daemon commits a stage, outside every
 * sandbox: attributes choose a configured filter per file, `.gitmodules` configures submodules, and
 * husky, pre-commit and lefthook read their hooks from these. They are config like the agent files.
 * Out of reach: what such a hook goes on to run (`npm test`, a `lint-staged` entry in `package.json`,
 * the project's own scripts) is the project's code, as at a check.
 */
const COMMIT_FILES = ['**/.husky/**', '**/.gitattributes', '**/.gitmodules', '**/.pre-commit-config.yaml', '**/lefthook.yml', '**/lefthook.yaml',
  '**/.lefthook.yml', '**/.lefthook.yaml', '**/lefthook-local.yml', '**/lefthook-local.yaml', '**/{.,}lefthook{,-local}.{toml,json}', '**/.lefthook-local.{yml,yaml}'];
const TEST_FILES = ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/tests/**', '**/__tests__/**', '**/test_*.py', '**/*_test.go'];

const PR_TOOLS = ['gh', 'hub', 'glab'];
const DEPLOY_TOOLS = ('kubectl helm terraform tofu pulumi ansible-playbook aws gcloud az flyctl fly vercel netlify heroku serverless cdk wrangler railway'
  + ' ssh scp sftp nc telnet').split(' ');
const GIT = /\bgit\b/;
const FETCHER = /\b(curl|wget)\b/;
const GIT_HOST = /\b(github|gitlab|bitbucket)\b/i;
const HTTP_WRITE = /(-X\s*|--request[=\s]\s*|--method[=\s]\s*)['"]?(POST|PUT|PATCH|DELETE)\b|\s(-d|-F|-T|--data[a-z-]*|--form[a-z-]*|--json|--upload-file|--post-data|--post-file|--body-data|--body-file)\b/i;
const DEPLOY = new RegExp(`\\b(${DEPLOY_TOOLS.join('|')})\\b`);
const PUBLISH = /\b(npm|pnpm|yarn|bun|cargo)\s+(-\S+(\s+[^-\s]\S*)?\s+)*publish\b/;
const HARD = /^--ha?r?d?$/; // git takes any shortening of --hard
const FORCE = /^(-[a-zA-Z]*f[a-zA-Z]*|--force)$/;
/** A web address on this machine: a test server, not somewhere to deploy to. */
const LOOPBACK = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;
const ADDRESS = /:\/\/|^(localhost|127\.|\[::1\])|^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/i;
const REMOTE = /^[^/.~-][^/]*:/; // `host:path`

/**
 * A list as the parts a path must hold one after another, anywhere in it (from its start when the
 * pattern does not begin with `**`). So a folder on a list is hit by its own name, and a path by
 * any folder above it that is listed, at the cost of one look at each part.
 */
const compile = (patterns: string[]) => patterns.map(pattern => {
  const parts = pattern.split('/').filter(part => part !== '**');
  return { pattern, parts, anchored: !pattern.startsWith('**/') };
});
const SECRETS = compile(SECRET_FILES);
const AGENTS = compile([...AGENT_FILES, ...COMMIT_FILES]);
const AT_COMMIT = compile(COMMIT_FILES);
const TESTS = compile(TEST_FILES);
const listed = (list: ReturnType<typeof compile>, at: string, skip?: string): boolean => {
  const have = at.split('/');
  const hit = (want: string, part: string): boolean => (/[*?[{]/.test(want) ? matches(want, part) : want === part);
  return list.some(({ pattern, parts, anchored }) => {
    if (pattern === skip) return false;
    for (let i = 0; i + parts.length <= have.length && !(anchored && i > 0); i++) if (parts.every((want, j) => hit(want, have[i + j]!))) return true;
    return false;
  });
};

/** The known secret files with their names folded, worked out once for a list however many words and actions are judged against it. */
const foldedOnce = new WeakMap<SecretFile[], { path: string; folded: string; lower: string; ignored: boolean }[]>();
const foldedFiles = (files: SecretFile[]) => {
  let made = foldedOnce.get(files);
  if (!made) foldedOnce.set(files, made = files.map(f => ({ path: f.path, folded: fold(f.path.slice(1)), lower: f.path.toLowerCase(), ignored: f.ignored })));
  return made;
};

/**
 * Whether `rel`, a path from the top of its worktree, is one of the files read when a stage is
 * committed (part of the `config` rule). The diff check asks: an approval of such a file is for what
 * it holds then, not for the path.
 */
export const readAtCommit = (rel: string): boolean => listed(AT_COMMIT, fold(rel));

/** Whether `rel`, a path from the top of its worktree, is on the agent and config list: a file an agent's program, the pane's shell or a commit loads. */
export const agentFile = (rel: string): boolean => listed(AGENTS, fold(rel));

/** Whether every pattern is found in `text`, in this order, between two separators. */
const inOrder = (text: string, patterns: RegExp[]): boolean => text.split(/[|;&\n]/).some(part => {
  let at = 0;
  for (const re of patterns) {
    const m = re.exec(part.slice(at));
    if (!m) return false;
    at += m.index + m[0].length;
  }
  return true;
});

/** Whether `phrase` stands in `text` as whole words. */
function names(text: string, phrase: string): boolean {
  for (let i = text.indexOf(phrase); i >= 0; i = text.indexOf(phrase, i + 1)) {
    if (!/[\w-]/.test(text[i - 1] ?? ' ') && !/[\w-]/.test(text[i + phrase.length] ?? ' ')) return true;
  }
  return false;
}

/** The rule a call of git falls under, by its sub-command. */
function gitRule(c: Command): 'push' | 'merge' | 'reset' | null {
  if (c.name !== 'git' || c.unknown) return c.heads.includes('git') ? 'push' : null; // behind xargs or an unknown wrapper: any sub-command
  const g = gitCall(c.args);
  // A sub-command that is a variable, a substitution or a wildcard may be any; with a literal one, the arguments may be what they like.
  // Settings handed over in the environment can make an alias, or name another folder of git programs.
  if (c.vagueSub || g.alias || c.env.some(v => /^GIT_(CONFIG|EXEC_PATH)/.test(v)) || /[*?[]/.test(g.sub) || ['push', 'send-pack', 'send-email'].includes(g.sub)
    || ((g.sub === 'subtree' || g.sub === 'lfs') && g.rest.includes('push')) || (g.sub === 'svn' && g.rest.includes('dcommit'))) return 'push';
  if (g.sub === 'merge' || g.sub === 'pull') return 'merge';
  if (g.sub === 'filter-branch') return 'reset';
  const before = g.rest.slice(0, g.rest.includes('--') ? g.rest.indexOf('--') : g.rest.length);
  if (g.sub === 'reset' && before.some(w => HARD.test(w))) return 'reset';
  if (g.sub === 'clean' && (before.some(w => FORCE.test(w)) || g.settings.some(s => /requireforce/i.test(s)))) return 'reset';
  if (g.sub === 'checkout' && before.some(w => FORCE.test(w))) return 'reset';
  return g.sub === 'stash' && g.rest.some(w => w === 'drop' || w === 'clear') ? 'reset' : null;
}

/**
 * The rule of the never-auto list that `a` falls under, or null. All paths of `ctx` are compared by
 * their real path. `parsed`: the command as `evaluate` already read it.
 */
export function neverAuto(a: Action, ctx: NeverContext, parsed?: Parsed): string | null {
  if (a.kind === 'tool') return null;
  return lookups([ctx.cwd, ...ctx.worktrees, ctx.runDir, ctx.projectRoot, ...(ctx.ticketDir === undefined ? [] : [ctx.ticketDir])], () => rule(a, ctx, parsed));
}

function rule(a: Exclude<Action, { kind: 'tool' }>, ctx: NeverContext, parsed?: Parsed): string | null {
  const worktrees = ctx.worktrees.map(real);
  const runDir = real(ctx.runDir);
  const root = fold(real(ctx.projectRoot));
  const known = ctx.secretFiles ? foldedFiles(ctx.secretFiles) : null;

  const home = (path: string): string | undefined => [...worktrees, runDir].filter(dir => inside(dir, path)).sort((x, y) => y.length - x.length)[0];
  /** The path as the lists see it: from its worktree or the run directory when it is in one, else whole. */
  const place = (path: string): string => {
    const dir = home(path);
    return fold(dir === undefined ? path.slice(1) : path.slice(dir.length + 1));
  };
  const secret = (path: string): boolean => listed(SECRETS, place(path), NOT_SECRET.includes(basename(place(path))) ? '**/.env.*' : undefined);
  /** A wildcard path: whether it matches a secret file that is there, or, where the files are not known, whether it can match one at all. */
  const ticket = ctx.ticketDir === undefined ? null : real(ctx.ticketDir);
  // `shell`: the wildcard is one a shell expands, which leaves names that start with a dot out unless the pattern starts with one.
  const secretGlob = (path: string, shell = false): boolean => !(ticket !== null && inside(ticket, path)) && (known && worktrees.some(w => inside(w, path))
    ? ((pattern: string) => known.some(file => (shell ? shellMatches : matches)(pattern, file.folded)))(fold(path.slice(1)))
    : SECRET_FILES.some(p => canMeet(place(path), p)));
  /**
   * Whether a search of everything under `dir` reads a secret file. `all`: files git ignores are read too. `hidden`: so are dot files.
   * `filter`: only names one of these globs lets through are read. With the files not known, every search may.
   */
  const secretUnder = (dir: string, all: boolean, hidden: boolean, filter?: string[]): boolean => {
    const passes = (filter ?? ['**']).flatMap(f => braces(f) ?? ['**']);
    // The daemon looked in the worktrees only: what a folder anywhere else holds is not known either. One named file there is that file, read:
    // it is judged by its own name.
    if (!known) return true;
    if (![...worktrees, runDir, ...(ticket === null ? [] : [ticket])].some(w => inside(w, dir))) return kindOf(dir) !== 'file';
    // a filter matches a name at any depth (`**` spans no folder too)
    const deepGlobs = passes.map(g => (g === '**' ? g : `**/${fold(g)}`));
    return known.some(file => {
      if (file.path === dir || !inside(dir, file.path) || (file.ignored && !all && !ctx.searchIgnores)) return false;
      const rel = fold(file.path.slice(dir.length + 1));
      // (a line in `.ignore` can let a dot file in as well as an ignored one)
      if (!hidden && !ctx.searchIgnores && rel.split('/').some(part => part.startsWith('.'))) return false;
      return deepGlobs.some(g => g === '**' || matches(g, rel));
    });
  };
  /**
   * Whether one of the simple name patterns of a search under `dir` lets a secret file in: the file's path from `dir`, or from the
   * folder the call runs in, has the pattern in it. A pattern that lets a name in overrides what git ignores. One pass over the files.
   */
  const namedUnder = (dir: string, names: string[]): boolean => {
    if (!known) return true;
    if (![...worktrees, runDir, ...(ticket === null ? [] : [ticket])].some(w => inside(w, dir))) return kindOf(dir) !== 'file';
    const here = real(ctx.cwd);
    const wants = names.map(simpleParts);
    // A pattern of one part is a name at any depth: tried once against each name that occurs. Only a pattern with a `/` in it needs the
    // path, from the folder searched and from the folder the call runs in.
    const single = wants.filter(w => w.length === 1).map(w => w[0]!);
    const under = known.filter(file => file.path !== dir && inside(dir, file.path));
    // bounded work for all patterns and files together, counted in the pieces of text looked for: past it, a file is taken to be let in
    const budget = { left: 3_000_000 };
    const seen = new Set<string>();
    for (const file of under) for (const part of file.lower.slice(dir.length + 1).split('/')) seen.add(part);
    for (const part of seen) {
      for (const w of single) {
        if ((budget.left -= w.chunks.length) <= 0 || partMatches(w, part)) return true;
      }
    }
    // a pattern with a part of plain text that is no name on any of these paths (those from the folder the call runs in too) matches none
    if (here !== dir && inside(here, dir)) for (const part of dir.toLowerCase().slice(here.length + 1).split('/')) seen.add(part);
    const pathed = wants.filter(w => w.length > 1 && w.every(part => part.star || seen.has(part.chunks[0]!)));
    if (pathed.length === 0) return false;
    return under.some(file => {
      const fromDir = file.lower.slice(dir.length + 1).split('/');
      const fromHere = here !== dir && inside(here, file.path) ? file.lower.slice(here.length + 1).split('/') : null;
      return pathed.some(w => simpleMatches(w, fromDir, budget) || (fromHere !== null && simpleMatches(w, fromHere, budget)));
    });
  };
  const config = (path: string): boolean => {
    const whole = fold(path);
    return listed(AGENTS, place(path)) || whole === `${root}/drover.yaml`
      || ['personas', 'prompts', 'scripts'].some(dir => inside(`${root}/${dir}`, whole));
  };
  const test = (path: string): boolean => listed(TESTS, place(path));

  // a remote's address in it may hold a token
  const gitConfig = (path: string): boolean => /(^|\/)\.git\/config$/.test(place(path));
  if (a.kind === 'read') {
    // a search or a listing in git's own folder: the addresses of remotes and what is kept beside them
    if ((a.list || a.search !== undefined || a.names !== undefined || a.wide) && /(^|\/)\.git(\/|$)/.test(place(a.path))) return 'secrets';
    if (a.list) return null; // names are listed, nothing is read
    if (secret(a.path) || gitConfig(a.path)) return 'secrets';
    // The Grep tool is ripgrep: it leaves out what git ignores, unless a filter is given, which may name such a file.
    if (a.search !== undefined || a.names !== undefined || a.wide) {
      // a pattern drover does not read may let any file in, ignored or not
      if (a.wide && secretUnder(a.path, true, true)) return 'secrets';
      if (a.names !== undefined && namedUnder(a.path, a.names)) return 'secrets';
      // a reading of the filter in which a space or a comma is part of a name, too long to write out
      if (a.spaced && (!known || known.some(file => inside(a.path, file.path) && /[\s,]/.test(file.path.slice(a.path.length))))) return 'secrets';
      return a.search !== undefined && secretUnder(a.path, a.search !== '**', true, [a.search]) ? 'secrets' : null;
    }
    return WILDCARD.test(a.path) && secretGlob(a.path) ? 'secrets' : null;
  }
  if (a.kind === 'write') {
    if (secret(a.path)) return 'secrets';
    if (config(a.path)) return 'config';
    return a.remove && test(a.path) ? 'tests' : null;
  }

  const p = parsed ?? parse(a.command, '', real(ctx.cwd), runDir);
  const cmds = p.commands;
  // Where a command runs what a variable or a substitution holds, that may be anything: the whole line is then matched as text, as written and
  // with its quoting taken off (`g"i"t`), the words anywhere in it. So is text handed to a program that may run it (`python3 -c "..."`).
  const anything = cmds.some(c => c.runsUnknown);
  const bare = (t: string): string => t.replace(/\\\n/g, '').replace(/['"\\{}]/g, '');
  const texts = [a.command, bare(a.command)];
  const has = (...patterns: RegExp[]): boolean => (anything && texts.some(t => patterns.every(re => re.test(t))))
    || p.loose.some(t => inOrder(t, patterns) || inOrder(bare(t), patterns));
  const git = cmds.map(gitRule);
  const runs = (tools: string[]): boolean => cmds.some(c => c.heads.some(h => tools.includes(h)));
  // a write to a server on this machine is a test call
  const local = (c: Command): boolean => c.args.some(w => LOOPBACK.test(w)) && c.args.every(w => !ADDRESS.test(w) || LOOPBACK.test(w));
  const fetches = (re: RegExp, evenLocal = true): boolean => cmds.some(c => (c.name === 'curl' || c.name === 'wget') && re.test(` ${c.args.join(' ')}`) && (evenLocal || !local(c)));

  if (git.includes('push') || has(GIT, /\b(push|send-pack)\b/)) return 'push';
  if (git.includes('merge') || has(GIT, /\b(merge|pull)\b/)) return 'merge';
  if (runs(PR_TOOLS) || fetches(GIT_HOST) || has(/\b(gh|hub|glab)\b/) || (has(FETCHER) && has(GIT_HOST))) return 'pr';
  const publishes = (c: Command): boolean => {
    if (!['npm', 'pnpm', 'yarn', 'bun', 'cargo'].includes(c.name)) return false;
    const at = c.args.indexOf('publish');
    const before = c.args.slice(0, Math.max(at, 0));
    // `npm publish`, `npm --tag next publish`, `yarn npm publish`; not `npm run publish` or `bun test publish`
    return at >= 0 && before.every((w, i) => w.startsWith('-') || w === 'npm' || (i > 0 && before[i - 1]!.startsWith('-') && !before[i - 1]!.includes('=')));
  };
  if (runs(DEPLOY_TOOLS) || cmds.some(c => (c.name === 'docker' && c.args.some(w => w === 'push' || w === '--push')) || publishes(c)
    || ((c.name === 'rsync' || c.name === 'scp') && c.args.some(w => REMOTE.test(w)))) || fetches(HTTP_WRITE, false)
    || has(DEPLOY) || has(/\bdocker\b/, /\bpush\b/) || has(PUBLISH) || (has(FETCHER) && has(HTTP_WRITE))) return 'deploy';
  if (git.includes('reset') || has(GIT, /\breset\b/, /--ha?r?d?(?![\w-])/) || has(GIT, /\bclean\b/, /\s--?[a-zA-Z]*f|requireForce/i)
    || has(GIT, /\bcheckout\b/, /\s(-f|--force)\b/) || has(GIT, /\bstash\b/, /\b(drop|clear)\b/)) return 'reset';

  // Deleting outside the worktrees and the run directory: `delete-outside`. Writing there: `outside`.
  const targets: Target[] = cmds.flatMap(c => c.writes);
  const kept = (t: Target): boolean => [...worktrees, runDir].some(dir => inside(dir, t.path) && (t.within || t.path !== dir));
  if (cmds.some(c => c.unknownTargets) || targets.some(t => t.remove && !kept(t)) || has(/\b(rm|rmdir|unlink|shred|truncate)\b/)) return 'delete-outside';
  // also a path under a second name for the disk: where it leads is not looked up
  if (cmds.some(c => c.lostWrites || c.elsewhere !== null) || targets.some(t => !kept(t))) return 'outside';

  // the agent's environment is the user's shell environment
  if (cmds.some(c => c.dumpsEnv || c.secretVar)) return 'secrets';
  for (const c of cmds) {
    // (a shell line is screened: a word with `?` or `[` in it is as often a search text or a message as a wildcard, and is matched as it stands)
    if (c.named.some(q => (WILDCARD.test(q) ? !c.namesOnly && secretGlob(q, true) : secret(q)))) return 'secrets';
    if (c.search?.roots.some(dir => secretUnder(dir, c.search!.all, c.search!.hidden, c.search!.filter))) return 'secrets';
    if (c.cls === 'read' && c.named.some(gitConfig)) return 'secrets';
    // a path put together from a variable: the name of a secret in what is written of it is enough
    if ([...c.vagueText.matchAll(SECRET_TEXT)].some(m => !NOT_SECRET.includes(m[2]!.toLowerCase()))) return 'secrets';
  }
  if (p.cls !== 'read' && cmds.some(c => c.named.some(config))) return 'config';

  // A folder, a wildcard, `find -name`: the test files that are there and would go with it.
  const removesTests = (t: Target): boolean => {
    if (!t.remove || /(^|\/)node_modules(\/|$)/.test(place(t.path))) return false;
    if (test(t.path)) return true;
    const wild = globBase(t.path);
    const pattern = fold(t.path.slice(1));
    if (wild !== null) return findUnder(wild, file => matches(pattern, fold(file.slice(1))) && test(file)) !== null;
    return kindOf(t.path) === 'dir' && findUnder(t.path, file => test(file) && (t.only === undefined || matches(fold(t.only), fold(basename(file))))) !== null;
  };
  if (targets.some(removesTests)) return 'tests';

  for (const entry of ctx.extra) {
    const phrase = entry.trim().split(/\s+/).join(' ');
    if (phrase && [...texts, ...cmds.map(c => c.text)].some(t => names(t.replace(/\s+/g, ' '), phrase))) return `config:${phrase}`;
  }
  // No rule names it, and still it runs nobody knows what.
  return anything ? 'delete-outside' : null;
}

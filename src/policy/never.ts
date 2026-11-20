/**
 * The built-in never-auto list (spec section 12): what no persona, config or ticket can allow
 * itself. Only a human's grant for the exact action lets one through. The names are what the
 * human sees in the ask.
 */
import { lstatSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { type Action, inside, real } from './actions';
import { braces, canMeet, fold, globBase, matches, WILDCARD } from './glob';
import { type Command, gitCall, parse, type Parsed, type Target } from './shell';

export interface NeverContext {
  cwd: string; worktrees: string[]; runDir: string; projectRoot: string; extra: string[];
  /** As `RunPolicy.secretFiles`. Left out or null: not known. */
  secretFiles?: string[] | null;
  /** The ticket folder: what a run may read there is drover's own text, which a wildcard may sweep up freely. */
  ticketDir?: string;
}

// All lists are matched with case and Unicode form ignored: `.ENV` is `.env` on macOS.
const SECRET_FILES = ['**/.env', '**/.env.*', '**/.envrc', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.keystore', '**/id_rsa*', '**/id_ed25519*',
  '**/id_ecdsa*', '**/id_dsa*', '**/.netrc', '**/.npmrc', '**/.pypirc', '**/.aws/credentials', '**/credentials.json',
  '**/secrets.{json,yaml,yml,toml,env,txt,ini,properties}', '**/kubeconfig',
  // where the tools an agent could push or publish with keep their logins
  '**/.ssh/**', '**/.gnupg/**', '**/.git-credentials', '**/.config/gh/**', '**/.docker/config.json', '**/.kube/config',
  '**/.claude.json', '**/.claude/.credentials.json', '**/.codex/auth.json'];
const NOT_SECRET = ['.env.example', '.env.sample', '.env.template'];
const SECRET_TEXT = /(^|[^\w.-])(\.env(\.[\w.-]*)?|[\w.-]*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa|dsa)|\.netrc|\.npmrc|credentials\.json)\b/gi;
// `.git`: its hooks and config run outside every sandbox.
const AGENT_FILES = ['**/claude.md', '**/claude.local.md', '**/agents.md', '**/.claude/**', '**/.codex/**', '**/.agents/**', '**/.cursor/**',
  '**/.cursorrules', '**/.opencode/**', '**/opencode.json', '**/.mcp.json', '**/drover.yaml', '**/.drover/**', '**/.git', '**/.git/**'];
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
/** In a line that cannot be read: a program that runs what a variable or a substitution holds, which may be anything. */
const RUNS_UNKNOWN = /(^|[;&|(\n]|\b(then|do|else)\s)\s*(eval|source|exec|\.)\s|\b(sh|bash|zsh|dash|ksh|fish)\s+(-\S+\s+)*-[a-zA-Z]*c\b/;
/** In text that cannot be read: `env`, `set`, `export -p`, `declare -p` standing alone as a command, or `printenv` anywhere. */
const DUMPS_ENV = /\bprintenv\b|(^|[;&|(\n]|\b(then|do|else)\s)\s*(env|set|export|declare|typeset|export\s+-p|declare\s+-p)\s*($|[;&|)\n])/;
const REMOTE = /^[^/.~-][^/]*:/; // `host:path`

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
  // settings handed over in the environment can make an alias, or name another folder of git programs
  if (g.alias || c.env.some(v => /^GIT_(CONFIG|EXEC_PATH)/.test(v)) || /[*?[]/.test(g.sub) || g.sub === 'push' || g.sub === 'send-pack') return 'push';
  if (g.sub === 'merge' || g.sub === 'pull') return 'merge';
  const before = g.rest.slice(0, g.rest.includes('--') ? g.rest.indexOf('--') : g.rest.length);
  if (g.sub === 'reset' && before.some(w => HARD.test(w))) return 'reset';
  if (g.sub === 'clean' && (before.some(w => FORCE.test(w)) || g.settings.some(s => /requireforce/i.test(s)))) return 'reset';
  if (g.sub === 'checkout' && before.some(w => FORCE.test(w))) return 'reset';
  return g.sub === 'stash' && g.rest.some(w => w === 'drop' || w === 'clear') ? 'reset' : null;
}

/** Whether a folder holds a file `isTest` accepts, `node_modules` and `.git` aside. A folder too large to look through is taken to. */
function holdsTests(dir: string, isTest: (path: string) => boolean): boolean {
  const todo = [dir];
  for (let seen = 0; todo.length;) {
    const at = todo.pop()!;
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      if (++seen > 5000 || isTest(join(at, e.name))) return true;
      if (e.isDirectory()) todo.push(join(at, e.name));
    }
  }
  return false;
}

/**
 * The rule of the never-auto list that `a` falls under, or null. All paths of `ctx` are compared by
 * their real path. `parsed`: the command as `evaluate` already read it.
 */
export function neverAuto(a: Action, ctx: NeverContext, parsed?: Parsed): string | null {
  if (a.kind === 'tool') return null;
  const worktrees = ctx.worktrees.map(real);
  const runDir = real(ctx.runDir);
  const root = fold(real(ctx.projectRoot));
  const known = ctx.secretFiles ?? null;

  const home = (path: string): string | undefined => [...worktrees, runDir].filter(dir => inside(dir, path)).sort((x, y) => y.length - x.length)[0];
  /** The path as the lists see it: from its worktree or the run directory when it is in one, else whole. */
  const place = (path: string): string => {
    const dir = home(path);
    return fold(dir === undefined ? path.slice(1) : path.slice(dir.length + 1));
  };
  // A folder on a list is hit by its own name (`x` stands for anything inside), and a path by any folder above it that is listed.
  const listed = (patterns: string[], at: string, skip?: string): boolean => {
    const parts = at.split('/');
    const forms = [`${at}/x`, ...parts.map((_, i) => parts.slice(0, i + 1).join('/'))];
    return patterns.some(p => p !== skip && forms.some(f => matches(p, f)));
  };
  const secret = (path: string): boolean => listed(SECRET_FILES, place(path), NOT_SECRET.includes(basename(place(path))) ? '**/.env.*' : undefined);
  /** A wildcard path: whether it matches a secret file that is there, or, where the files are not known, whether it can match one at all. */
  const ticket = ctx.ticketDir === undefined ? null : real(ctx.ticketDir);
  const secretGlob = (path: string): boolean => !(ticket !== null && inside(ticket, path)) && (known && worktrees.some(w => inside(w, path))
    ? known.some(file => matches(fold(path.slice(1)), fold(file.slice(1))))
    : SECRET_FILES.some(p => canMeet(place(path), p)));
  /** Whether a search of everything under `dir` reads a secret file. `hidden`: hidden files are searched too. */
  const secretUnder = (dir: string, hidden: boolean, filter = '**'): boolean => {
    const passes = braces(filter) ?? ['**'];
    if (!known) return true;
    return known.some(file => {
      const rel = file.slice(dir.length + 1);
      if (file === dir || !inside(dir, file) || (!hidden && rel.split('/').some(part => part.startsWith('.')))) return false;
      return passes.some(g => g === '**' || matches(fold(g), fold(rel)) || matches(`**/${fold(g)}`, fold(rel)));
    });
  };
  const config = (path: string): boolean => {
    const whole = fold(path);
    return listed(AGENT_FILES, place(path)) || whole === `${root}/drover.yaml`
      || ['personas', 'prompts', 'scripts'].some(dir => inside(`${root}/${dir}`, whole));
  };
  const test = (path: string): boolean => listed(TEST_FILES, place(path));

  if (a.kind === 'read') {
    if (a.list) return null; // names are listed, nothing is read
    if (secret(a.path)) return 'secrets';
    if (a.search !== undefined) return secretUnder(a.path, true, a.search) ? 'secrets' : null;
    return WILDCARD.test(a.path) && secretGlob(a.path) ? 'secrets' : null;
  }
  if (a.kind === 'write') {
    if (secret(a.path)) return 'secrets';
    if (config(a.path)) return 'config';
    return a.remove && test(a.path) ? 'tests' : null;
  }

  const p = parsed ?? parse(a.command, '', real(ctx.cwd));
  const cmds = p.commands;
  // What could not be read is matched as text: the command as written and with its quoting taken off (`g"i"t`), the words anywhere in it.
  const bare = (t: string): string => t.replace(/\\\n/g, '').replace(/['"\\{}]/g, '');
  const texts = [a.command, bare(a.command)];
  const has = (...patterns: RegExp[]): boolean => (p.opaque && texts.some(t => patterns.every(re => re.test(t))))
    || p.loose.some(t => inOrder(t, patterns) || inOrder(bare(t), patterns));
  const git = cmds.map(gitRule);
  const runs = (tools: string[]): boolean => cmds.some(c => c.heads.some(h => tools.includes(h)));
  const fetches = (re: RegExp): boolean => cmds.some(c => (c.name === 'curl' || c.name === 'wget') && re.test(` ${c.args.join(' ')}`));

  // `git pu$x`: a variable or a substitution right after git may be any sub-command
  if (git.includes('push') || has(GIT, /\b(push|send-pack)\b/) || (p.opaque && texts.some(t => inOrder(t, [GIT, /[$`]/])))) return 'push';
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
    || ((c.name === 'rsync' || c.name === 'scp') && c.args.some(w => REMOTE.test(w)))) || fetches(HTTP_WRITE)
    || has(DEPLOY) || has(/\bdocker\b/, /\bpush\b/) || has(PUBLISH) || (has(FETCHER) && has(HTTP_WRITE))) return 'deploy';
  if (git.includes('reset') || has(GIT, /\breset\b/, /--ha?r?d?(?![\w-])/) || has(GIT, /\bclean\b/, /\s--?[a-zA-Z]*f|requireForce/i)
    || has(GIT, /\bcheckout\b/, /\s(-f|--force)\b/) || has(GIT, /\bstash\b/, /\b(drop|clear)\b/)) return 'reset';

  // Writing or deleting outside the worktrees and the run directory; `/dev/null` and its like are not targets at all.
  const targets: Target[] = cmds.flatMap(c => c.writes);
  const kept = (t: Target): boolean => [...worktrees, runDir].some(dir => inside(dir, t.path) && (t.within || t.path !== dir));
  if (cmds.some(c => c.unknownTargets) || targets.some(t => !kept(t)) || has(/\b(rm|rmdir|unlink|shred|truncate)\b/)
    || (p.unread && RUNS_UNKNOWN.test(a.command))) return 'delete-outside';

  // the agent's environment is the user's shell environment
  if (cmds.some(c => c.dumpsEnv) || (p.opaque && texts.some(t => DUMPS_ENV.test(t)))) return 'secrets';
  for (const c of cmds) {
    if (c.named.some(q => (WILDCARD.test(q) ? !c.namesOnly && secretGlob(q) : secret(q)))) return 'secrets';
    if (c.search?.roots.some(dir => secretUnder(dir, c.search!.hidden))) return 'secrets';
  }
  if (p.opaque && texts.some(t => [...t.matchAll(SECRET_TEXT)].some(m => !NOT_SECRET.includes(m[2]!.toLowerCase())))) return 'secrets';
  if (p.cls !== 'read' && cmds.some(c => c.named.some(config))) return 'config';

  const isFolder = (path: string): boolean => {
    try {
      return lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  // A folder, a wildcard, `find -name`: the test files that are there and would go with it.
  const removesTests = (t: Target): boolean => {
    if (!t.remove || /(^|\/)node_modules(\/|$)/.test(place(t.path))) return false;
    if (test(t.path)) return true;
    const wild = globBase(t.path);
    if (wild !== null) return holdsTests(wild, file => test(file) && matches(fold(t.path.slice(1)), fold(file.slice(1))));
    return isFolder(t.path) && holdsTests(t.path, file => test(file) && (t.only === undefined || matches(fold(t.only), fold(basename(file)))));
  };
  if (targets.some(removesTests)) return 'tests';

  for (const entry of ctx.extra) {
    const phrase = entry.trim().split(/\s+/).join(' ');
    if (phrase && [...texts, ...cmds.map(c => c.text)].some(t => names(t.replace(/\s+/g, ' '), phrase))) return `config:${phrase}`;
  }
  return null;
}

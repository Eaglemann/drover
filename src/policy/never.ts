/**
 * The built-in never-auto list (spec section 12): what no persona, config or ticket can allow
 * itself. Only a human's grant for the exact action lets one through. The names are what the
 * human sees in the ask.
 */
import { basename } from 'node:path';
import { type Action, inside, real } from './actions';
import { matches, WILDCARD } from './glob';
import { classify, parse, wordPaths } from './shell';

export interface NeverContext { cwd: string; worktrees: string[]; runDir: string; projectRoot: string; extra: string[] }

// All lists are matched with case and Unicode form ignored: `.ENV` is `.env` on macOS.
const SECRET_FILES = ['**/.env', '**/.env.*', '**/*.pem', '**/id_rsa*', '**/id_ed25519*', '**/.netrc', '**/.aws/credentials',
  '**/credentials.json', '**/secrets.*',
  // where the tools an agent could push or publish with keep their logins
  '**/.ssh/**', '**/.gnupg/**', '**/.git-credentials', '**/.config/gh/**', '**/.docker/config.json', '**/.kube/config',
  '**/.claude.json', '**/.claude/.credentials.json', '**/.codex/auth.json'];
const NOT_SECRET = ['.env.example', '.env.sample', '.env.template'];
const SECRET_NAMES = ['.env', '.env.local', 'x.pem', 'id_rsa', 'id_ed25519', '.netrc', 'credentials.json', 'secrets.yml'];
const SECRET_TEXT = /(^|[^\w.-])(\.env(\.[\w.-]*)?|[\w.-]*\.pem|id_rsa|id_ed25519|\.netrc|credentials\.json)\b/gi;
// `.git`: its hooks and config run outside every sandbox.
const AGENT_FILES = ['**/claude.md', '**/claude.local.md', '**/agents.md', '**/.claude/**', '**/.codex/**', '**/.agents/**',
  '**/.mcp.json', '**/drover.yaml', '**/.drover/**', '**/.git', '**/.git/**'];
const TEST_FILES = ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/tests/**', '**/__tests__/**', '**/test_*.py', '**/*_test.go'];

const GIT = /\bgit\b/;
const FETCHER = /\b(curl|wget)\b/;
const GIT_HOST = /\b(github|gitlab|bitbucket)\b/i;
const HTTP_WRITE = /(-X\s*|--request[=\s]\s*|--method[=\s]\s*)['"]?(POST|PUT|PATCH|DELETE)\b|\s(-d|-F|-T|--data[a-z-]*|--form[a-z-]*|--json|--upload-file|--post-data|--post-file|--body-data|--body-file)\b/i;
const DEPLOY = /\b(kubectl|helm|terraform|tofu|pulumi|ansible-playbook|aws|gcloud|az|flyctl|fly|vercel|netlify|heroku|serverless|cdk|wrangler|railway)\b/;
const PUBLISH = /\b(npm|pnpm|yarn|bun|cargo)\s+(-\S+(\s+[^-\s]\S*)?\s+)*publish\b/; // options, with a value each, may come first
const HARD = /--ha?r?d?(?![\w-])/; // git takes any shortening of --hard
const DISCARD = /\s--(\s|$)|\s\.{1,2}(\/|\s|$)|\s(-f|--force)\b/;
const REMOVERS = /^(rm|rmdir|unlink|shred)$/;
/** What may stand before the command of a simple command: shell keywords, wrappers with their options, `git` before `rm`. */
const BEFORE_COMMAND = /^(if|then|else|elif|do|while|until|!|sudo|doas|command|builtin|exec|env|nohup|time|timeout|nice|xargs|git|-.*|\d+.*|.*=.*)$/;

const fold = (s: string): string => s.normalize('NFKC').toLowerCase();

/** Whether every pattern is found in `text`, in this order. */
function inOrder(text: string, patterns: RegExp[]): boolean {
  let at = 0;
  for (const re of patterns) {
    const m = re.exec(text.slice(at));
    if (!m) return false;
    at += m.index + m[0].length;
  }
  return true;
}

/** Whether `phrase` stands in `text` as whole words. */
function names(text: string, phrase: string): boolean {
  for (let i = text.indexOf(phrase); i >= 0; i = text.indexOf(phrase, i + 1)) {
    if (!/[\w-]/.test(text[i - 1] ?? ' ') && !/[\w-]/.test(text[i + phrase.length] ?? ' ')) return true;
  }
  return false;
}

/** The rule of the never-auto list that `a` falls under, or null. All paths of `ctx` are compared by their real path. */
export function neverAuto(a: Action, ctx: NeverContext): string | null {
  if (a.kind === 'tool') return null;
  const worktrees = ctx.worktrees.map(real);
  const runDir = real(ctx.runDir);
  const root = fold(real(ctx.projectRoot));

  /** The path as the lists see it: from its worktree or the run directory when it is in one, else whole. */
  const place = (path: string): string => {
    const home = [...worktrees, runDir].filter(dir => inside(dir, path)).sort((x, y) => y.length - x.length)[0];
    return fold(home === undefined ? path.slice(1) : path.slice(home.length + 1));
  };
  // `x` stands for anything inside: a folder on a list is hit by its own name too.
  const listed = (list: string[], at: string, skip?: string): boolean =>
    list.some(p => p !== skip && (matches(p, at) || matches(p, `${at}/x`)));
  const secret = (path: string): boolean => {
    const at = place(path);
    const name = basename(at);
    if (listed(SECRET_FILES, at, NOT_SECRET.includes(name) ? '**/.env.*' : undefined)) return true;
    // A wildcard that can match a secret file's name.
    return [name, ...name.split(/[\s,{}]+/)].some(piece => WILDCARD.test(piece) && SECRET_NAMES.some(secretName => matches(piece, secretName)));
  };
  const config = (path: string): boolean => {
    const whole = fold(path);
    return listed(AGENT_FILES, place(path)) || whole === `${root}/drover.yaml`
      || ['personas', 'prompts', 'scripts'].some(dir => inside(`${root}/${dir}`, whole));
  };
  const test = (path: string): boolean => listed(TEST_FILES, place(path));

  if (a.kind !== 'shell') {
    if (secret(a.path)) return 'secrets';
    if (a.kind === 'write' && config(a.path)) return 'config';
    return a.kind === 'write' && a.remove && test(a.path) ? 'tests' : null;
  }

  const p = parse(a.command, real(ctx.cwd));
  // The command as written and with its quoting taken off: `g"i"t push` and `git \<newline>push` are `git push`.
  const texts = [a.command, a.command.replace(/\\\n/g, '').replace(/['"\\{}]/g, '')];
  /**
   * Whether the patterns are found in this order within one simple command: between the separators of
   * the text, or in the words of a command as it was split (a quoted `;` is no separator). When the
   * command cannot be read, finding them anywhere is enough.
   */
  const has = (...patterns: RegExp[]): boolean => (p.opaque
    ? texts.some(t => patterns.every(re => re.test(t)))
    : texts.some(t => t.split(/[|;&\n]/).some(part => inOrder(part, patterns))) || p.plain.some(c => inOrder(c, patterns)));

  if (has(GIT, /\b(push|send-pack)\b/)) return 'push';
  if (has(GIT, /\b(merge|pull)\b/)) return 'merge';
  if (has(/\b(gh|hub|glab)\b/) || (has(FETCHER) && has(GIT_HOST))) return 'pr';
  if (has(DEPLOY) || has(/\bdocker\b/, /\bpush\b/) || has(PUBLISH) || (has(FETCHER) && has(HTTP_WRITE))) return 'deploy';
  if (has(GIT, /\breset\b/, HARD) || has(GIT, /\bclean\b/, /\s--?[a-zA-Z]*f|requireForce/i)
    || has(GIT, /\bcheckout\b/, DISCARD) || has(GIT, /\brestore\b/)) return 'reset';

  // What `rm` and its like are given, behind any wrapper; and where `find -delete` starts.
  const removed = p.commands.flatMap(words => {
    const at = words.findIndex(w => !BEFORE_COMMAND.test(basename(w)));
    const [name = '', ...args] = at < 0 ? [] : words.slice(at).map((w, i) => (i ? w : basename(w)));
    if (REMOVERS.test(name)) {
      // `xargs rm` removes what it is handed: anything
      return [...args.filter(w => !w.startsWith('-')), ...(words.slice(0, at).some(w => basename(w) === 'xargs') ? ['/'] : [])];
    }
    if (name !== 'find' || !args.includes('-delete')) return [];
    const starts = args.slice(0, args.findIndex(w => w.startsWith('-')));
    return (starts.length ? starts : ['.']).map(start => `${start}/x`); // something inside each folder it starts from
  }).flatMap(w => wordPaths(w, p.bases));
  const kept = (path: string): boolean => [...worktrees, runDir].some(dir => path !== dir && inside(dir, path));
  if (removed.some(path => !kept(path)) || (p.opaque && has(/\brm(dir)?\b/))) return 'delete-outside';

  if (p.paths.some(secret)) return 'secrets';
  if (p.opaque && texts.some(t => [...t.matchAll(SECRET_TEXT)].some(m => !NOT_SECRET.includes(m[2]!.toLowerCase())))) return 'secrets';
  if (classify(a.command, '') !== 'read' && p.paths.some(config)) return 'config';
  if (removed.some(test)) return 'tests';

  for (const entry of ctx.extra) {
    const phrase = entry.trim().split(/\s+/).join(' ');
    if (phrase && [...texts, ...p.plain].some(t => names(t.replace(/\s+/g, ' '), phrase))) return `config:${phrase}`;
  }
  return null;
}

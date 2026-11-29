import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const TEMPLATE = join(import.meta.dir, 'template');
const LUUMO = join(import.meta.dir, 'template-luumo');

export const TEMPLATE_FILES = ['drover.yaml', 'personas/planner.md', 'personas/minimalist.md', 'personas/skeptic.md', 'personas/dispatcher.md',
  'personas/security.md', 'personas/standards.md', 'personas/coverage.md', 'personas/scribe.md', 'personas/keeper.md',
  'personas/comprehension.md', 'personas/readiness.md',
  'prompts/intake.md', 'prompts/spec.md', 'prompts/build.md', 'prompts/review.md', 'prompts/manual-test.md', 'prompts/pr.md', 'prompts/review-brief.md', 'prompts/remember.md',
  'prompts/spec-review.md'];

/** The luumo template's own files; it takes its personas, but for `tester`, from the default template. */
const LUUMO_FILES = ['drover.yaml', 'personas/tester.md', 'prompts/brainstorm.md', 'prompts/spec.md', 'prompts/spec-review.md', 'prompts/plan.md',
  'prompts/execute.md', 'prompts/review.md', 'prompts/testing.md', 'prompts/manual-test.md', 'prompts/pr.md', 'prompts/debug.md', 'prompts/fix.md',
  'prompts/review-brief.md', 'prompts/remember.md'];

export class InitRefused extends Error {}

const exists = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };

/** From the folder's name; a folder named `.drover` (the project kept inside its repo) is named after the folder above it. */
export function projectName(dir: string): string {
  const path = resolve(dir);
  const folder = basename(path) === '.drover' ? basename(dirname(path)) : basename(path);
  return folder.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'my-project';
}

/** Copy the template into `dir`. Writes nothing if any template file is already there. */
export function initProject(dirArg: string, template: 'default' | 'luumo' = 'default'): { dir: string; name: string; files: string[] } {
  const dir = dirArg.length > 1 ? dirArg.replace(/\/+$/, '') || '/' : dirArg;
  const root = resolve(dir);
  const from = (folder: string) => (f: string): [string, string] => [join(folder, f), f]; // source, destination
  const pairs = template === 'luumo'
    ? [...LUUMO_FILES.map(from(LUUMO)), ...TEMPLATE_FILES.filter(f => f.startsWith('personas/')).map(from(TEMPLATE))]
    : TEMPLATE_FILES.map(from(TEMPLATE));
  const files = pairs.map(([, f]) => f);
  if (exists(join(root, 'drover.yaml'))) throw new InitRefused(`drover.yaml already exists in ${dir}`);
  const clash = files.find(f => exists(join(root, f)));
  if (clash) throw new InitRefused(`${clash} already exists in ${dir}`);
  const name = projectName(dir);
  const created: string[] = [];
  try {
    for (const [source, f] of pairs) {
      let text = readFileSync(source, 'utf8');
      if (f === 'drover.yaml') text = text.replace(/^name: .*$/m, `name: "${name}"`);
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), text, { flag: 'wx' });
      created.push(join(root, f));
    }
  } catch (e) {
    for (const p of created) rmSync(p, { force: true });
    throw e;
  }
  return { dir, name, files };
}

import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const TEMPLATE = join(import.meta.dir, 'template');

export const TEMPLATE_FILES = ['drover.yaml', 'personas/planner.md', 'personas/minimalist.md', 'personas/skeptic.md', 'personas/dispatcher.md',
  'personas/security.md', 'personas/standards.md', 'personas/coverage.md', 'personas/scribe.md', 'personas/keeper.md',
  'personas/comprehension.md', 'personas/readiness.md',
  'prompts/intake.md', 'prompts/spec.md', 'prompts/build.md', 'prompts/review.md', 'prompts/manual-test.md', 'prompts/pr.md', 'prompts/review-brief.md', 'prompts/remember.md',
  'prompts/spec-review.md'];

export class InitRefused extends Error {}

const exists = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };

/** From the folder's name; a folder named `.drover` (the project kept inside its repo) is named after the folder above it. */
export function projectName(dir: string): string {
  const path = resolve(dir);
  const folder = basename(path) === '.drover' ? basename(dirname(path)) : basename(path);
  return folder.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'my-project';
}

/** Copy the template into `dir`. Writes nothing if any template file is already there. */
export function initProject(dirArg: string): { dir: string; name: string; files: string[] } {
  const dir = dirArg.length > 1 ? dirArg.replace(/\/+$/, '') || '/' : dirArg;
  const root = resolve(dir);
  if (exists(join(root, 'drover.yaml'))) throw new InitRefused(`drover.yaml already exists in ${dir}`);
  const clash = TEMPLATE_FILES.find(f => exists(join(root, f)));
  if (clash) throw new InitRefused(`${clash} already exists in ${dir}`);
  const name = projectName(dir);
  const created: string[] = [];
  try {
    for (const f of TEMPLATE_FILES) {
      let text = readFileSync(join(TEMPLATE, f), 'utf8');
      if (f === 'drover.yaml') text = text.replace(/^name: .*$/m, `name: "${name}"`);
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), text, { flag: 'wx' });
      created.push(join(root, f));
    }
  } catch (e) {
    for (const p of created) rmSync(p, { force: true });
    throw e;
  }
  return { dir, name, files: TEMPLATE_FILES };
}

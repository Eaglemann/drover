import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const TEMPLATE = join(import.meta.dir, 'template');

export const TEMPLATE_FILES = ['drover.yaml', 'personas/planner.md', 'personas/minimalist.md', 'personas/skeptic.md',
  'prompts/intake.md', 'prompts/spec.md', 'prompts/build.md', 'prompts/review.md', 'prompts/manual-test.md', 'prompts/pr.md'];

export class InitRefused extends Error {}

export const projectName = (dir: string): string => basename(resolve(dir)).toLowerCase().replace(/[^a-z0-9-]/g, '-');

/** Copy the template into `dir`. Writes nothing if any template file is already there. */
export function initProject(dir: string): { dir: string; name: string; files: string[] } {
  const root = resolve(dir);
  if (existsSync(join(root, 'drover.yaml'))) throw new InitRefused(`drover.yaml already exists in ${dir}`);
  const clash = TEMPLATE_FILES.find(f => existsSync(join(root, f)));
  if (clash) throw new InitRefused(`${clash} already exists in ${dir}`);
  const name = projectName(dir);
  for (const f of TEMPLATE_FILES) {
    let text = readFileSync(join(TEMPLATE, f), 'utf8');
    if (f === 'drover.yaml') text = text.replace(/^name: .*$/m, `name: ${name}`);
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text, { flag: 'wx' });
  }
  return { dir, name, files: TEMPLATE_FILES };
}

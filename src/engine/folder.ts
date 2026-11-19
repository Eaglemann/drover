import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ticketDir } from '../paths';
import type { Proof } from '../types';

export function validKey(key: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key) && !key.includes('..');
}

export function createTicketFolder(key: string, title: string, body: string): string {
  if (!validKey(key)) throw new Error(`invalid ticket key: ${key}`);
  const dir = ticketDir(key);
  if (existsSync(dir)) throw new Error(`ticket folder already exists: ${dir}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ticket.md'), `# ${title}\n\n${body}\n`);
  return dir;
}

/** The directory of run `n`, created if needed; it is always directly inside the ticket folder. */
export function runDir(key: string, n: number, stageId: string): string {
  const root = resolve(ticketDir(key));
  const dir = resolve(root, `${String(n).padStart(2, '0')}-${stageId}`);
  if (!validKey(key) || dirname(dir) !== root) throw new Error(`run directory for stage ${stageId} would be outside the ticket folder of ${key}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeResult(dir: string, result: { status: 'pass' | 'reject'; summary: string; proof: Proof | null; rounds: number }): void {
  writeFileSync(join(dir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
}

export function readRepos(dir: string): string[] | null {
  const file = join(dir, 'repos.json');
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(parsed) || !parsed.every(r => typeof r === 'string')) {
    throw new Error(`${file} must be a JSON array of strings`);
  }
  return parsed;
}

export function branchName(template: string, key: string, title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  const out = template.replace('{key}', () => key).replace('{slug}', () => slug);
  return slug === '' ? out.replace(/-+$/, '') : out;
}

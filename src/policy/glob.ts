/** Path patterns as `ask_first` and the built-in lists write them. */

const compiled = new Map<string, Bun.Glob>();

/** Whether `path` (relative, `/` separated) matches `pattern`. `**` spans directories, including none; dotfiles match. */
export function matches(pattern: string, path: string): boolean {
  let glob = compiled.get(pattern);
  if (!glob) {
    if (compiled.size >= 500) compiled.clear(); // patterns also come from agents (a Grep glob): no unbounded growth
    compiled.set(pattern, glob = new Bun.Glob(pattern));
  }
  return glob.match(path);
}

export const WILDCARD = /[*?[{]/;

/** For a path with a wildcard in it, the folder everything it can match lies under; null for a plain path. */
export function globBase(path: string): string | null {
  if (!WILDCARD.test(path)) return null;
  const parts = path.split('/');
  return parts.slice(0, parts.findIndex(part => WILDCARD.test(part))).join('/') || '/';
}

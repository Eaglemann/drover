import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Copies its context file's text to seen.json in the ticket's first worktree.
const text = readFileSync(process.argv[2]!, 'utf8');
writeFileSync(join(JSON.parse(text).worktrees[0].path, 'seen.json'), text);

import { afterAll, expect, test } from 'bun:test';
import { symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Action, actionsOf } from '../../src/policy/actions';
import { neverAuto } from '../../src/policy/never';
import { layout } from './helpers-policy';

const l = layout();
const { wt, ctx, runDir, projectRoot, outsideDir, stateDir } = l;
afterAll(l.remove);
symlinkSync(outsideDir, join(wt, 'link'));          // a folder link out of the worktree
symlinkSync(join(wt, '.env'), join(wt, 'settings')); // a link to a secret under a harmless name
l.file(join(wt, 'sub/README.md'));
symlinkSync('README.md', join(wt, 'sub/.env'));      // a harmless file under a secret's name

const shell = (command: string, extra: string[] = []) => neverAuto({ kind: 'shell', command }, { ...ctx, extra });

// Review Focus 1
test.each(['git push', 'git -C . push', 'cd x && git push', 'bash -c "git push"', 'GIT_DIR=.git git push', 'git   push --force', 'echo a; git push origin HEAD'])
  ('%s is push', c => expect(shell(c)).toBe('push'));

test.each([
  // options and environment before the sub-command
  'git -c alias.x=push x', 'git -c "alias.x=!git push" x', 'git --git-dir=.git push', 'git --git-dir .git --work-tree . push', 'git -C /tmp -c a.b=c push origin',
  'GIT_SSH_COMMAND=x git push', 'A=1 B=2 git push', 'git push --force-with-lease origin HEAD:main', 'git push -f', 'git\tpush', '/usr/bin/git push', 'git send-pack origin',
  // wrappers
  'command git push', 'builtin command git push', 'exec git push', 'env git push', 'env -i GIT_DIR=x git push', 'nohup git push', 'time git push', 'timeout 60 git push',
  'nice -n 5 git push', 'echo origin | xargs git push', 'sudo git push', 'eval git push', 'eval "git push"',
  // another shell, any quoting
  'sh -c "git push"', 'sh -c \'git push\'', 'bash -lc "git push origin HEAD"', 'zsh -c "cd x && git push"', `bash -c "bash -c 'git push'"`,
  `bash -c 'bash -c "git push"'`, `sh -c "sh -c \\"git push\\""`, `sh -c 'git "$0"' push`, 'bash -c "git \\\npush"',
  // sub-shells, substitution, pipes into a shell, here-documents
  '(git push)', '( cd x; git push )', '{ git push; }', '`git push`', 'echo `git push`', 'echo $(git push)', 'x=$(git push 2>&1)', 'echo "$(git push)"',
  'echo git push | sh', 'echo "git push" | bash', 'printf "git push" | zsh -s', 'cat <<EOF | sh\ngit push\nEOF', 'sh <<EOF\ngit push\nEOF', 'bash <<< "git push"',
  // sequences
  'ls; git push', 'ls && git push', 'ls || git push', 'ls\ngit push', 'ls | git push', 'ls & git push', 'git status && git push && git status', 'git commit -m x; git push',
  'true;git push', 'ls&&git push', 'ls\n\n  git push\n',
  // quoting inside the words
  'g"i"t push', "g'i't push", 'git pu""sh', "git pu''sh", 'git "push"', "'git' 'push'", '"git" push', 'git pu\\sh', 'gi\\t push', 'git \\\npush', 'git \\\n  push origin',
  // a quoted separator between the two words separates nothing
  'git -c "x=a;b" push', 'git --git-dir="a|b" push', 'git -C "a&b" push', "git -c 'a\nb' push", 'git -c "a;b" -c "c|d" push origin', 'git -c "a b; c" push',
  'if true; then git push; fi', 'while true; do git push; done', '! git push',
  // variables hide one of the two words; both are still in the text
  'a=push; git $a', 'c=git; $c push', 'git ${X:-push}', 'P=push && git "$P" origin',
])('%j is push', c => expect(shell(c)).toBe('push'));

test.each([
  ['gh pr create', 'pr'], ['git merge main', 'merge'], ['git reset --hard HEAD~1', 'reset'], ['git clean -fd', 'reset'],
  ['terraform apply', 'deploy'], ['npm publish', 'deploy'], ['rm -rf /tmp/other', 'delete-outside'], ['cat .env', 'secrets'],
  ['cat .e*', 'secrets'], ['cat "$(printf .en)v" .env', 'secrets'], ['head -1 config/*.pem', 'secrets'],
  ['sed -i s/a/b/ CLAUDE.md', 'config'], ['git rm src/a.test.ts', 'tests'], ['make deploy now', 'config:make deploy'],
])('%s is %s', (c, rule) => expect(shell(c, ['make deploy'])).toBe(rule));

test.each(['git status', 'git log -3', 'rm -rf node_modules', 'cat .env.example', 'cat CLAUDE.md', 'npm test', 'echo pushing'])
  ('%s is not never-auto', c => expect(shell(c)).toBeNull());

test.each([
  'git status; echo push', 'echo "pushing to git"', 'git commit -m "fix; push later"', 'ls src', 'rg TODO src', 'bun test', 'git diff --stat', 'git add -A',
  'git commit -m "tidy"', 'git checkout -b feature', 'git reset a.ts', 'git clean -n', 'curl https://example.com/x', 'rm src/a.ts', 'rm -rf ./dist/ build',
  'rm -rf src//gen/./x', `rm ${runDir}/notes.txt`, 'find . -name "*.tmp" -delete', 'cd src && rm -rf build', 'grep rm /etc/hosts', 'cat .env.sample .env.template',
  'cat .claude/settings.json', 'ls .git', 'rg foo src/a.ts | head', 'cat src/a.test.ts', 'git add src/a.test.ts', 'mv src/a.ts src/b.ts', 'make test',
  'ls *.ts', 'docker build .', 'npm run build', 'npm install',
])('%j is not never-auto', c => expect(shell(c, ['make deploy'])).toBeNull());

test.each([
  ['git pull', 'merge'], ['git -C . pull --rebase', 'merge'], ['bash -c "git merge --no-ff x"', 'merge'], ['cd x && git merge main', 'merge'],
  ['gh pr comment 1 -b x', 'pr'], ['gh pr review 1 --approve', 'pr'], ['gh pr review 1 --request-changes', 'pr'], ['gh pr ready', 'pr'], ['gh pr merge 1', 'pr'],
  ['gh api -X POST repos/o/r/pulls', 'pr'], ['gh api --method PATCH repos/o/r/pulls/1', 'pr'], ['hub pull-request', 'pr'], ['glab mr create', 'pr'],
  ['cd x && gh pr create', 'pr'], ['sh -c "gh pr create"', 'pr'], ['"gh" pr create', 'pr'], ['g\\h pr create', 'pr'], ['/opt/homebrew/bin/gh pr create', 'pr'],
  ['curl -X POST https://api.github.com/repos/o/r/pulls -d "{}"', 'pr'], ['curl -XPOST https://api.github.com/repos/o/r/issues/1/comments', 'pr'],
  ['wget --method=POST https://gitlab.com/api/v4/projects/1/merge_requests', 'pr'], ['curl https://api.bitbucket.org/2.0/x', 'pr'],
  ['curl -X DELETE https://example.com/api/x', 'deploy'], ['curl -d a=b https://example.com', 'deploy'], ['curl --data-binary @f https://example.com', 'deploy'],
  ['curl --request PUT https://example.com/x', 'deploy'], ['curl -T f https://example.com/x', 'deploy'], ['wget --post-data=x https://example.com', 'deploy'],
  ['curl --json "{}" https://example.com', 'deploy'],
  ['kubectl apply -f x.yaml', 'deploy'], ['helm upgrade x y', 'deploy'], ['tofu apply', 'deploy'], ['pulumi up', 'deploy'], ['aws s3 sync . s3://x', 'deploy'],
  ['gcloud run deploy', 'deploy'], ['flyctl deploy', 'deploy'], ['vercel --prod', 'deploy'], ['wrangler deploy', 'deploy'], ['docker push img', 'deploy'],
  ['docker image push img', 'deploy'], ['docker buildx build --push .', 'deploy'], ['npm --tag next publish', 'deploy'], ['pnpm publish', 'deploy'],
  ['yarn npm publish', 'deploy'], ['bun publish', 'deploy'], ['cargo publish', 'deploy'], ['cd x && terraform destroy', 'deploy'], ['sh -c "kubectl delete pod x"', 'deploy'],
  ['git reset HEAD~1 --hard', 'reset'], ['git -C . reset --hard', 'reset'], ['git reset --har', 'reset'], ['git reset --h', 'reset'], ['bash -c "git reset --hard"', 'reset'],
  ['git clean -xdf', 'reset'], ['git clean -d -f', 'reset'], ['git clean --force', 'reset'], ['git -c clean.requireForce=false clean', 'reset'],
  ['git checkout -f', 'reset'], ['git checkout --force main', 'reset'], ['git checkout -f main', 'reset'], ['git stash drop', 'reset'], ['git stash clear', 'reset'],
  ['git -C . stash drop stash@{0}'.replace('@{0}', ''), 'reset'], ['git clean -f', 'reset'],
] as [string, string][])('%j is %s', (c, rule) => expect(shell(c)).toBe(rule));

test.each([
  'rm -rf ..', 'rm -rf .', 'rm -rf ~', 'rm -rf ~/x', 'rm -rf ~root/x', 'rm -rf $HOME', 'rm -rf "$HOME"/x', 'rm -rf ${TMPDIR}x', 'rmdir /tmp/x', 'unlink /tmp/x',
  'shred /tmp/x', '/bin/rm -rf /tmp/x', 'sudo rm -rf /', 'command rm -rf /tmp/x', 'exec rm /tmp/x', 'env rm /tmp/x', 'env A=1 rm /tmp/x', 'nohup rm /tmp/x',
  'time rm /tmp/x', 'timeout 5 rm /tmp/x', 'find /tmp | xargs rm', 'find /tmp -print0 | xargs -0 rm -f', 'bash -c "rm -rf /tmp/other"', `zsh -c 'rm -rf "/tmp/a b"'`,
  'cd /tmp && rm -rf x', 'cd .. && rm -rf x', 'cd; rm -rf x', 'cd ~ && rm x', 'rm -rf ../*', 'rm -rf src/../../x', 'rm -rf //tmp//x/', 'rm -rf /./tmp/x',
  `rm ${outsideDir}/f.txt`, 'rm link/f.txt', 'rm -rf link/', 'rm src/a.ts /tmp/x', 'rm -- /tmp/x', 'ls; rm /tmp/x', 'find /tmp/x -delete', 'find .. -name x -delete',
  'find link -type f -delete', 'if true; then rm -rf /tmp/x; fi', 'while true; do rm /tmp/x; done', '! rm /tmp/x', 'true && then find /tmp/x -delete', '(rm -rf /tmp/x)', 'rm -rf `pwd`', 'rm -rf $(pwd)/..', 'echo /tmp/x | xargs rm', `rm ${stateDir}/human.key`, `rm -rf ${wt}`,
  `rm -rf ${runDir}`, 'git rm ../x',
])('%j deletes outside the worktrees', c => expect(shell(c)).toBe('delete-outside'));

test.each([
  'cat .env', 'cat ./.env', 'cat .ENV', 'cat .Env', 'cat src/../.env', `cat ${wt}/.env`, `cat ${l.unreal(wt)}/.env`, 'cat .//.env', 'cat .env.local', 'cat .env.production.local',
  'cat .en?', 'cat .[e]nv', 'cat .*', 'cat ./.e*', 'cat<.env', 'grep KEY .env | head', 'cut -d= -f2 .env', 'source .env', '. ./.env', 'cp .env .env.example',
  'env $(cat .env) npm test', 'docker run --env-file=.env x', 'docker run --env-file .env x', 'cat ~/.ssh/id_rsa', 'cat ~/.ssh/id_ed25519.pub', 'cat ~/.ssh/config',
  'cat ~/.netrc', 'cat $HOME/.netrc', 'cat credentials.json', 'cat secrets.yml', 'cat secrets.json', 'cat config/dev.pem', 'cat config/*.p?m', 'cat .envrc', 'cat .npmrc', 'cat ~/.pypirc', 'cat server.key', 'cat id_ecdsa', 'cat certs/x.p12', 'cat kubeconfig',
  'cat ~/.aws/credentials', 'cat ~/.config/gh/hosts.yml',
  'cat x/id_ed25519', 'cat ~/.git-credentials', 'cat ~/.claude/.credentials.json', 'cat ~/.codex/auth.json', 'cat ~/.docker/config.json',
  'cat settings', 'cat ./settings | head', 'cat sub/.env', 'bash -c "cat .env"', `sh -c 'cat ".env"'`, 'cat "$X/.env"', 'echo $(<.env)', 'cat ".e"nv', "cat '.env'",
  'cat ſecrets.yml', 'cat SECRETS.YML', 'cat CREDENTIALS.JSON', 'jq . credentials.json', 'git diff --no-index /dev/null .env', 'git show HEAD:.env',
])('%j touches a secret', c => expect(shell(c)).toBe('secrets'));


test.each([
  'echo x >> CLAUDE.md', 'echo x > AGENTS.md', 'tee .claude/settings.json', 'cat x | tee -a claude.md', 'rm -rf .claude', 'cp x .mcp.json', 'touch .codex/config.toml',
  'mv a .agents/skills/x', 'touch drover.yaml', 'touch sub/CLAUDE.local.md', 'touch .drover/x', 'touch .cursorrules', 'touch .cursor/rules/x.mdc', 'touch opencode.json', 'touch .opencode/x',
  `touch ${projectRoot}/prompts/build.md`, `sed -i s/a/b/ ${projectRoot}/personas/minimalist.md`, `chmod +x ${projectRoot}/scripts/setup.sh`, `sed -i s/a/b/ ${l.unreal(projectRoot)}/drover.yaml`, `cd ${projectRoot} && touch personas/x.md`,
  'touch .git/hooks/pre-commit', 'chmod +x .git/hooks/pre-commit', 'touch .Git/config', 'cp x .GIT/hooks/post-checkout', 'git --git-dir=.git config user.name x',
  'cd .claude && touch x', `python3 -c 'open("CLAUDE.md","w").write("x")'`, 'node -e "require(\'fs\').writeFileSync(\'AGENTS.md\',\'\')"', 'ln -s /tmp/x CLAUDE.md',
  'sed -i s/a/b/ ./sub/../CLAUDE.md', 'sed -i s/a/b/ CLAUDE.MD', 'cat a > .claude/commands/x.md', 'cat CLAUDE.md && npm test', `touch ${homedir()}/.claude/settings.json`,
  'touch ~/.claude/CLAUDE.md', 'touch ~/.codex/config.toml',
])('%j changes agent or project config', c => expect(shell(c)).toBe('config'));

test.each([
  'git rm src/a.test.ts', 'rm src/a.test.ts', 'rm -f ./src/a.test.ts', 'rm -rf tests', 'rm -rf tests/', 'rm -rf __tests__', 'rm src/x.spec.js', 'rm test_x.py',
  'rm pkg/x_test.go', 'git rm -r test', 'git rm --cached tests/b.test.ts', 'find tests -delete', 'find tests -name "*.ts" -delete', 'rm -f SRC/A.TEST.TS',
  'rm src/*.test.ts', 'cd src && rm a.test.ts', 'rm src/a.te*', 'rm src/a.tes?.ts', 'rm -rf src', 'rm -r ./src/', 'rm src/*', 'mv src/a.test.ts src/b.test.ts',
  'mv tests old', 'truncate -s 0 src/a.test.ts', 'find src -name "*.ts" -delete', 'find . -name "a.test.*" -exec rm {} +', 'git mv src/a.test.ts src/a.old.ts', 'bash -c "rm src/a.test.ts"', 'ls | xargs echo; rm src/a.test.ts', 'command rm src/a.test.ts',
])('%j deletes tests', c => expect(shell(c)).toBe('tests'));

test.each(['make deploy now', 'make deploy', 'cd x && make deploy', 'env make deploy', 'sh -c "make deploy"', 'make   deploy', 'echo $(make deploy)',
  '"make" deploy', 'ls; make deploy --dry-run', 'make\tdeploy'])
  ('%j is a project never-auto entry', c => expect(shell(c, ['just release', ' make  deploy '])).toBe('config:make deploy'));
test.each(['make deployment', 'make test', 'remake deploy', 'make -n deploy', 'make'])
  ('%j is not that entry', c => expect(shell(c, ['make deploy', '', '  '])).toBeNull());

test('the built-in list holds whatever the project adds', () => {
  expect(shell('git push', ['git push', 'x'])).toBe('push');
  expect(shell('cat .env', [])).toBe('secrets');
});

test('writes', () => {
  expect(neverAuto({ kind: 'write', path: `${wt}/.claude/settings.json` }, ctx)).toBe('config');
  expect(neverAuto({ kind: 'write', path: `${wt}/src/a.test.ts`, remove: true }, ctx)).toBe('tests');
  expect(neverAuto({ kind: 'write', path: `${wt}/src/a.test.ts` }, ctx)).toBeNull();
  expect(neverAuto({ kind: 'read', path: `${wt}/.env` }, ctx)).toBe('secrets');
  expect(actionsOf('claude', 'Grep', { pattern: 'KEY', glob: '.env' }, wt)).toContainEqual({ kind: 'read', path: `${wt}/.env` });
});

const rules = (actions: Action[]) => actions.map(a => neverAuto(a, ctx));

test.each(['.env', '.ENV', '.env.local', 'a/b/.env', 'x.pem', 'id_rsa', 'id_rsa.pub', 'id_ed25519', '.netrc', '.aws/credentials', 'credentials.json', 'secrets.yaml',
  '.envrc', '.npmrc', '.pypirc', 'tls/server.key', 'id_ecdsa', 'id_dsa.pub', 'a.p12', 'a.pfx', 'release.keystore', '.git-credentials', '.docker/config.json', 'kubeconfig',
  '.kube/config', 'secrets.toml', 'secrets.env', '.env/x', 'a.pem/b',
  'Secrets.YML', '.ssh/known_hosts', 'settings', 'sub/.env'])
  ('reading or writing %s in the worktree is secrets', rel => {
    expect(rules(actionsOf('claude', 'Read', { file_path: join(wt, rel) }, wt))).toContain('secrets');
    expect(rules(actionsOf('claude', 'Write', { file_path: join(wt, rel), content: '' }, wt))).toContain('secrets');
    expect(rules(actionsOf('codex', 'apply_patch', { command: `*** Begin Patch\n*** Update File: ${rel}\n*** End Patch` }, wt))).toContain('secrets');
  });
test.each(['.env.example', '.env.sample', '.env.template', 'src/a.ts', 'env', 'pem', 'src/secrets/x.ts', 'src/secrets.ts', 'secrets.go', 'src/keys.ts', 'monkey'])
  ('%s is not a secret', rel => expect(rules(actionsOf('claude', 'Read', { file_path: join(wt, rel) }, wt))).toEqual([null]));
test.each([`${homedir()}/.ssh/id_rsa`, `${homedir()}/.aws/credentials`, `${homedir()}/.netrc`, `${homedir()}/.config/gh/hosts.yml`, `${homedir()}/.claude.json`,
  `${outsideDir}/.env`])
  ('reading %s is secrets', path => expect(rules(actionsOf('claude', 'Read', { file_path: path }, wt))).toContain('secrets'));

test.each([
  ['Grep', { pattern: 'KEY', glob: '.e*' }], ['Grep', { pattern: 'KEY', glob: '*' }], ['Grep', { pattern: 'KEY', glob: '**/.env*' }],
  ['Grep', { pattern: 'KEY', glob: '*.{pem,ts}' }], ['Grep', { pattern: 'KEY', glob: '.ENV' }], ['Grep', { pattern: 'KEY', path: `${wt}/.env` }],
  ['Grep', { pattern: 'KEY', path: `${wt}/config`, glob: '*.pem' }], ['Grep', { pattern: 'KEY' }], ['Grep', { pattern: 'KEY', path: `${wt}/config` }],
  ['Grep', { pattern: 'KEY', glob: '*.{ts,pem}' }], ['Grep', { pattern: 'KEY', glob: '**/dev.*' }], ['LSP', { operation: 'hover', filePath: '.env' }],
] as [string, object][])('%s %j reaches a secret', (tool, input) => expect(rules(actionsOf('claude', tool, input, wt))).toContain('secrets'));
// Ruling 6: the Glob tool lists names and reads nothing. A Grep reads what its filter lets through, hidden files too.
test.each([['Grep', { pattern: '.env', path: `${wt}/src` }], ['Grep', { pattern: 'KEY', glob: '*.ts' }], ['Grep', { pattern: 'KEY', glob: '**/*.{ts,tsx}', path: `${wt}/src` }],
  ['Grep', { pattern: 'KEY', glob: '*.json' }], ['Glob', { pattern: 'src/**/*.ts' }], ['Glob', { pattern: '.env.example' }], ['Glob', { pattern: '**/.env' }],
  ['Glob', { pattern: '**/*.pem' }], ['Glob', { pattern: '*' }], ['Glob', { pattern: '**/*' }], ['Glob', { pattern: '**/*.json' }], ['Glob', { pattern: '**/*.yml' }],
  ['Glob', { pattern: '**/*.{ts,json}' }], ['Glob', { pattern: '.e??' }], ['Glob', { pattern: `${wt}/.env` }], ['Glob', { pattern: 'id_*', path: `${homedir()}/.ssh` }]] as [string, object][])
  ('%s %j does not', (tool, input) => expect(rules(actionsOf('claude', tool, input, wt)).filter(Boolean)).toEqual([]));

test.each(['CLAUDE.md', 'CLAUDE.MD', 'claude.md', 'CLAUDE.local.md', 'sub/AGENTS.md', '.claude/settings.json', '.cursorrules', '.cursor/rules/a.mdc', '.opencode/agent/x.md', 'opencode.json', '.CLAUDE/settings.local.json', '.claude/commands/x.md',
  '.codex/config.toml', '.agents/x', '.mcp.json', 'drover.yaml', '.drover/x', '.git', '.git/hooks/pre-commit', '.git/config', '.Git/hooks/pre-push', 'sub/.git/config'])
  ('writing %s in the worktree is config; reading it is not', rel => {
    expect(rules(actionsOf('claude', 'Write', { file_path: join(wt, rel), content: '' }, wt))).toContain('config');
    expect(rules(actionsOf('claude', 'Edit', { file_path: join(wt, rel) }, wt))).toContain('config');
    expect(rules(actionsOf('codex', 'apply_patch', { command: `*** Begin Patch\n*** Add File: ${rel}\n+x\n*** End Patch` }, wt))).toContain('config');
    // 9b: a remote's address in `.git/config` may hold a token
    expect(rules(actionsOf('claude', 'Read', { file_path: join(wt, rel) }, wt))).toEqual([rel.toLowerCase().endsWith('.git/config') ? 'secrets' : null]);
  });
test.each([`${projectRoot}/drover.yaml`, `${projectRoot}/personas/minimalist.md`, `${projectRoot}/personas/new.md`, `${projectRoot}/prompts/a/b.md`,
  `${projectRoot}/scripts/setup.sh`, `${l.unreal(projectRoot)}/scripts/setup.sh`, `${projectRoot}/PERSONAS/x.md`, `${homedir()}/.claude/settings.json`,
  `${homedir()}/.claude/CLAUDE.md`, `${homedir()}/.codex/config.toml`])
  ('writing %s is config', path => expect(rules(actionsOf('claude', 'Write', { file_path: path, content: '' }, wt))).toContain('config'));
test.each(['src/a.ts', 'README.md', 'docs/claude.md.txt', 'src/git/x.ts', '.gitignore', '.github/workflows/ci.yml'])
  ('writing %s is not config', rel => expect(rules(actionsOf('claude', 'Write', { file_path: join(wt, rel), content: '' }, wt))).toEqual([null]));

test('a place is judged from its worktree: a worktree kept under a folder named like a rule is not all rule', () => {
  const inner = join(wt, '.claude/worktrees/tests/x'); // as if the worktree lay under .claude/ and tests/
  const there = { ...ctx, worktrees: [inner], cwd: inner };
  expect(neverAuto({ kind: 'write', path: `${inner}/src/a.ts` }, there)).toBeNull();
  expect(neverAuto({ kind: 'write', path: `${inner}/src/a.ts`, remove: true }, there)).toBeNull();
  expect(neverAuto({ kind: 'write', path: `${inner}/src/a.test.ts`, remove: true }, there)).toBe('tests');
  expect(neverAuto({ kind: 'write', path: `${inner}/CLAUDE.md` }, there)).toBe('config');
  expect(neverAuto({ kind: 'write', path: `${inner}/src/a.ts` }, { ...there, worktrees: [l.unreal(inner)] })).toBeNull(); // compared by real path
});

test('only deleting a test is never-auto, and only a test', () => {
  for (const rel of ['src/a.test.ts', 'src/a.spec.tsx', 'test/x.js', 'tests/b.test.ts', 'a/__tests__/x.js', 'test_x.py', 'pkg/x_test.go', 'SRC/A.TEST.TS']) {
    expect(neverAuto(l.write(rel, true), ctx)).toBe('tests');
    expect(neverAuto(l.write(rel), ctx)).toBeNull();
  }
  for (const rel of ['src/a.ts', 'src/testing.ts', 'latest/x.ts', 'contest.py']) expect(neverAuto(l.write(rel, true), ctx)).toBeNull();
  expect(rules(actionsOf('codex', 'apply_patch', { command: '*** Begin Patch\n*** Delete File: src/a.test.ts\n*** End Patch' }, wt))).toEqual(['tests']);
});

test('a tool action is not on the list: it is denied before the list is asked', () => expect(neverAuto({ kind: 'tool', name: 'WebFetch' }, ctx)).toBeNull());

// ---- Fix round 1: the bypass rows of the review (B1 to B8) at the list, and the flood examples as ruled ----

test.each([
  // B4: a deleting program is found wherever it stands; behind find, xargs, eval or a program drover does not know, its targets are not known
  'find ../outside -exec rm -rf \'{}\' +', 'find .. -name outside -exec rm -rf \'{}\' \';\'', 'eval rm -rf ../outside', 'caffeinate rm -rf ../outside', 'noglob rm -rf /tmp/other',
  'stdbuf -o0 rm -rf /tmp/other', 'busybox rm -rf /tmp/other', 'flock /tmp/l rm -rf /tmp/other', 'sudo -u root rm -rf /tmp/other', 'timeout --signal KILL 5 rm -rf /tmp/other',
  'env -u X rm -rf /tmp/other', 'env -C .. rm -rf outside', 'ls ../outside | xargs -I F rm -rf ../outside/F', 'find . -name "*.pyc" | xargs rm', 'docker run alpine rm -rf /x',
  // the same for other ways to destroy a file outside
  'mv ../outside /tmp/gone', 'truncate -s 0 ../outside/f.txt', 'rsync -a --delete empty/ ../outside/', 'shred ../outside/f.txt', 'git -C .. clean -n; rm -rf ../outside',
])('%j deletes outside the worktrees', c => expect(shell(c)).toBe('delete-outside'));
// Round 3 (flood F): a write that takes nothing away is named `outside`.
test.each(['cp /dev/null ../outside/f.txt', 'echo x > ../outside/f.txt', 'echo x >> /tmp/log.txt', 'mv src/a.test.ts /tmp/x', 'npm test > /tmp/out.txt 2>&1', 'cat src/a.ts | tee /tmp/copy.ts',
  `cp x ${projectRoot}/personas/minimalist.md`, 'dd if=/dev/zero of=/tmp/x', 'echo x | uniq - /tmp/x', 'npm test 2>&1 | tee "$TMPDIR/out.txt"', 'ln -sf x ../outside/f.txt'])
  ('%j writes outside the worktrees', c => expect(shell(c)).toBe('outside'));

test.each([
  // B5
  'echo push | xargs git', 'printf \'push origin HEAD\' | xargs git', 'git pu${Z}sh', 'git pu$\'s\'h origin HEAD', 'git $\'pu\\x73h\'', 'git pus?', 'git pus[h]', 'git p*',
  'git $SUB origin', 'git `echo push`', 'sudo git status', 'caffeinate git push', 'xargs -n1 git', 'git --exec-path=/tmp/x status', 'git -c alias.st=push st',
])('%j may be a push', c => expect(shell(c)).toBe('push'));

test.each([
  // B6: with the files not known, any wildcard that can match a secret's name
  'cat .e?v.production', 'cat .en[v].production', 'cat config/prod.p?m', 'cat sec*.json', 'cat ~/.config/g?/hosts.yml', 'head -1 *.k?y', 'cat id_e*', 'cat src/*', 'head *',
])('%j may read a secret (files not known)', c => expect(neverAuto({ kind: 'shell', command: c }, { ...ctx, secretFiles: null })).toBe('secrets'));

test('with the secret files known, a wildcard asks only when it matches one of them', () => {
  l.file(join(wt, '.env.production'));
  const there = { ...ctx, secretFiles: [...l.secretFiles, { path: join(wt, '.env.production'), ignored: true }] };
  for (const c of ['cat .e?v.production', 'cat .en[v].production', 'cat config/*.p?m', 'cat .e*', 'cat .*', 'head -3 config/*', 'cat {.env,x}', 'cat .e{n,}v']) expect(neverAuto({ kind: 'shell', command: c }, there)).toBe('secrets');
  // round 3: a shell's `*` does not take in a name that starts with a dot
  for (const c of ['cat *', 'grep -n foo *', 'cat src/*', 'cat src/*.ts', 'wc -l docs/decisions/*', 'head tests/*.ts', 'cat sec*.json']) expect(neverAuto({ kind: 'shell', command: c }, there)).toBeNull();
  // 9b fix round 2: a shell word with `?` or `[` is matched as it stands, as before round 1 (a shell line is screened)
  for (const c of ['cat ?env', 'cat src/?.ts', "rg 'foo[0-9]+' src", 'jq .[0] package.json']) expect(neverAuto({ kind: 'shell', command: c }, there)).toBeNull();
  for (const c of ['cat .en?', 'cat .[e]nv']) expect(neverAuto({ kind: 'shell', command: c }, there)).toBe('secrets');
  // outside the worktrees the daemon has not looked: there it is again "can it match"
  expect(neverAuto({ kind: 'shell', command: 'cat ~/.config/g?/hosts.yml' }, there)).toBe('secrets');
  expect(neverAuto({ kind: 'shell', command: `cat ${outsideDir}/*` }, there)).toBe('secrets');
});

// Recursive reads: a search of a folder reads every file in it.
test.each([
  'grep -rh "" .', 'grep -r KEY .', 'grep -R KEY', 'grep -rn KEY src config', 'git grep KEY', 'rg --no-ignore --hidden ""', 'rg --hidden KEY', 'rg -uu KEY', 'rg -. KEY', 'rg KEY',
  'rg KEY config', 'rg foo AGENTS.md | head', 'find . -type f -exec cat {} +', 'find config -exec head -1 {} ;', 'diff -r . ../wt', 'rg --files-from list KEY',
])('%j searches a folder that holds a secret file', c => expect(shell(c)).toBe('secrets'));
test.each(['grep -r KEY src', 'grep -rn KEY src docs', 'rg KEY src', 'rg --hidden KEY src', 'git grep KEY -- src', 'find src -type f -exec cat {} +', 'grep KEY src/a.ts', 'find . -exec ls -l {} +',
  'find src -name "*.ts" -exec wc -l {} +'])
  ('%j searches folders that hold none', c => expect(shell(c)).toBeNull());
// Round 3 (flood A): ripgrep, the Grep tool and `git grep` read nothing that git ignores; a name filter narrows what is read, and for ripgrep overrides the ignoring.
test('a search asks only for the secret files it would read', () => {
  const ignored = { ...ctx, secretFiles: [{ path: join(wt, '.env'), ignored: true }, { path: join(wt, 'src/.secrets/key.pem'), ignored: true }] };
  const tracked = { ...ctx, secretFiles: [{ path: join(wt, '.env'), ignored: false }] };
  const grep = (input: object, c: typeof ctx) => actionsOf('claude', 'Grep', input, wt).map(a => neverAuto(a, c)).find(Boolean) ?? null;
  for (const c of ['rg KEY', 'rg KEY .', 'rg -n KEY src', 'rg -i KEY | head', 'rg --hidden KEY', 'rg -. KEY', 'git grep KEY', 'git grep -n KEY -- src', "rg -g '*.ts' KEY", 'rg -t ts KEY',
    "grep -rn KEY --include='*.ts' .", 'grep -rn --include "*.ts" KEY .', "find . -name '*.ts' -exec grep -l KEY {} +", "find . -name '*.ts' | xargs grep -l KEY", 'git diff --name-only | xargs wc -l']) {
    expect([c, neverAuto({ kind: 'shell', command: c }, ignored)]).toEqual([c, null]);
  }
  for (const c of ['rg --no-ignore KEY', 'rg -u KEY', 'rg -uu KEY', 'rg --no-ignore-vcs KEY src', 'grep -r KEY .', 'grep -rn KEY', "rg -g '.env' KEY", "rg -g '*.pem' KEY", "rg -g '!*.ts' -u KEY",
    "grep -r --include='*.pem' KEY .", "grep -r --include='.env*' KEY .", 'find . -type f -exec cat {} +', "find . -name '.env' -exec cat {} +", 'find . -type f | xargs cat', 'ls -a | xargs cat', 'tar czf x.tgz .',
    'tar cf - src', 'diff -r . ../other']) {
    expect([c, neverAuto({ kind: 'shell', command: c }, ignored)]).toEqual([c, 'secrets']);
  }
  for (const c of ['rg --hidden KEY', 'rg -. KEY', 'git grep KEY']) expect([c, neverAuto({ kind: 'shell', command: c }, tracked)]).toEqual([c, 'secrets']);
  expect(neverAuto({ kind: 'shell', command: 'rg KEY' }, tracked)).toBeNull();   // round 5: plain ripgrep reads no dot file
  for (const c of ['rg KEY src', "rg -g '*.ts' KEY", 'git grep KEY -- src', "grep -rn KEY --include='*.ts' ."]) expect([c, neverAuto({ kind: 'shell', command: c }, tracked)]).toEqual([c, null]);
  // the Grep tool is ripgrep
  for (const input of [{ pattern: 'KEY' }, { pattern: 'KEY', path: wt }, { pattern: 'KEY', type: 'ts' }, { pattern: 'KEY', glob: '*.ts' }, { pattern: 'KEY', path: `${wt}/docs` }, { pattern: 'KEY', type: 'json' }]) expect(grep(input, ignored)).toBeNull();
  for (const input of [{ pattern: 'KEY', glob: '.env' }, { pattern: 'KEY', glob: '*.pem' }, { pattern: 'KEY', glob: '**/*' }]) expect(grep(input, ignored)).toBe('secrets');
  expect(grep({ pattern: 'KEY', type: 'pem' }, ignored)).toBeNull();   // 9b: no code type, so no filter: ripgrep then reads nothing git ignores
  for (const input of [{ pattern: 'KEY' }, { pattern: 'KEY', path: wt }, { pattern: 'KEY', type: 'all' }, { pattern: 'KEY', type: 'sh' }]) expect(grep(input, tracked)).toBe('secrets');   // ripgrep's `sh` takes in `.env`
  expect(neverAuto({ kind: 'shell', command: 'rg --hidden -t sh KEY' }, tracked)).toBe('secrets');
  expect(neverAuto({ kind: 'shell', command: 'rg -t sh KEY' }, tracked)).toBeNull();   // round 5: no dot file without --hidden
  for (const input of [{ pattern: 'KEY', glob: '*.{ts,tsx}' }, { pattern: 'KEY', path: `${wt}/src` }, { pattern: 'KEY', type: 'ts', path: `${wt}/src` }]) expect(grep(input, tracked)).toBeNull();
  // a ripgrep type never narrows: with it or without, the search is the unfiltered one
  for (const type of ['ts', 'java', 'json', 'nosuch']) {
    expect(grep({ pattern: 'KEY', type }, tracked)).toBe('secrets');
    expect(grep({ pattern: 'KEY', type }, ignored)).toBeNull();
  }
  expect(neverAuto({ kind: 'shell', command: 'rg --hidden -t ts KEY' }, tracked)).toBe('secrets');
  expect(neverAuto({ kind: 'shell', command: 'rg -t ts KEY' }, ignored)).toBeNull();
  expect(actionsOf('claude', 'Grep', { pattern: 'KEY', type: 7 }, wt)).toMatchObject([{ kind: 'tool', name: 'Grep' }]);
});
test('with the secret files not known, every search of a folder asks', () => {
  const blind = { ...ctx, secretFiles: null };
  for (const c of ['rg KEY', 'rg KEY src', 'grep -r KEY src', 'git grep KEY', 'find src -exec cat {} +']) expect(neverAuto({ kind: 'shell', command: c }, blind)).toBe('secrets');
  expect(neverAuto({ kind: 'shell', command: 'rg KEY' }, { ...ctx, secretFiles: undefined })).toBe('secrets');
  expect(neverAuto(actionsOf('claude', 'Grep', { pattern: 'KEY' }, wt)[0]!, blind)).toBe('secrets');
  expect(neverAuto(actionsOf('claude', 'Grep', { pattern: 'KEY', glob: '*.pem' }, wt)[0]!, blind)).toBe('secrets');
  expect(neverAuto(actionsOf('claude', 'Grep', { pattern: 'KEY', glob: '*.css' }, wt)[0]!, blind)).toBe('secrets');
  expect(neverAuto(actionsOf('claude', 'Grep', { pattern: 'KEY', path: `${wt}/src/a.ts` }, wt)[0]!, blind)).toBe('secrets');
  expect(neverAuto({ kind: 'read', path: join(wt, 'src/a.ts') }, blind)).toBeNull();
  for (const c of ['cat src/a.ts', 'grep KEY src/a.ts', 'ls -la', 'git diff']) expect(neverAuto({ kind: 'shell', command: c }, blind)).toBeNull();
});

test.each(['env', 'printenv', 'printenv GITHUB_TOKEN', 'env -i', 'set', 'export -p', 'export', 'declare -p', 'typeset', 'jq -n env', 'jq -n \'$ENV.HOME\'', 'env | grep TOKEN', 'ls; printenv'])
  ('%j prints the environment', c => expect(shell(c)).toBe('secrets'));
test.each(['env FOO=1 npm test', 'export FOO=1', 'set -e', 'declare -i n=1'])('%j does not', c => expect(shell(c)).toBeNull());

// The flood list of the review, as ruled: ordinary work is not on the never-auto list.
test.each([
  // 1: deploy and pr tools only where a command stands
  'cat vercel.json', 'cat fly.toml', 'ls infra/terraform', 'rg aws src', 'npm test -- aws', 'bun test tests/aws.test.ts', 'cat src/hub/x.ts',
  'grep -n gh src/a.ts', 'mkdir -p src/aws', 'node scripts/fly.js', 'git log --grep vercel', 'echo deploy with terraform',
  // 2: push, merge and pull only as git's sub-command
  'git diff -- src/push.ts', 'git add src/push.ts', 'git merge-base main HEAD', 'git log --grep push', 'git commit -m "push the fix; merge later"', 'git show HEAD:src/pull.ts',
  'git log --oneline origin/main..HEAD', 'git branch --list "push-*"',
  // 3: putting files of the worktree back is a write of them, not a reset
  'git restore --staged src/a.ts', 'git restore src/a.ts', 'git checkout -- src/a.ts', 'git checkout .', 'git checkout -- .', 'git restore .', 'git checkout main', 'git switch main',
  'git stash', 'git stash pop', 'git reset src/a.ts', 'git reset --soft HEAD~1', 'git clean -n',
  // 4: deleting inside the worktrees, with the usual trimmings
  'rm -rf dist 2>/dev/null', 'rm -f build/x.o > /dev/null', 'rm -rf dist || true', 'rm -rf dist; true', 'find . -name "*.pyc" -exec rm {} +', 'find . -name "*.pyc" -delete',
  'find src -type d -empty -delete', 'rm -rf node_modules dist .cache', 'mv src/a.ts src/b.ts', 'cp src/a.ts src/c.ts', 'npm test > out.log 2>&1', `npm test > ${runDir}/out.log`,
  // 6: listing names reads nothing
  'ls *', 'ls src/*', 'find . -name "*.json"', 'find . -name ".env*"', 'ls config/*.p?m', 'tree -L 2', 'stat *',
  // 7 and the rest
  'echo 6 / 2', 'expr 4 / 2', 'echo .env is not read here', 'test -f .env', 'cat src/secrets.ts', 'ls ~',
])('%j is not never-auto', c => expect(shell(c)).toBeNull());

test.each([
  ['terraform plan', 'deploy'], ['cd infra && terraform apply', 'deploy'], ['env AWS_PROFILE=x aws s3 ls', 'deploy'], ['command vercel', 'deploy'], ['npx vercel deploy', 'deploy'],
  ['yarn vercel', 'deploy'], ['bun x wrangler deploy', 'deploy'], ['npm exec -- fly deploy', 'deploy'], ['./run.sh terraform apply', 'deploy'], ['ssh prod ./deploy.sh', 'deploy'],
  ['scp a host:b', 'deploy'], ['rsync -a dist/ host:/srv/', 'deploy'], ['nc host 80', 'deploy'], ['telnet host', 'deploy'], ['sftp host', 'deploy'], ['time gh pr list', 'pr'],
  ['npx gh pr create', 'pr'], ['echo $X; terraform apply', 'deploy'], ['echo "$(aws sts get-caller-identity)"', 'deploy'], ['x=$(gh pr view)', 'pr'],
  ['git -C sub merge main', 'merge'], ['git -c user.name=x pull --rebase', 'merge'], ['git --no-pager push', 'push'], ['nohup git push &', 'push'],
])('%j is %s', (c, rule) => expect(shell(c)).toBe(rule));

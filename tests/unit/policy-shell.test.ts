import { expect, test } from 'bun:test';
import { classify, parse, type ShellClass, split } from '../../src/policy/shell';

const CLI = '/s/runs/9/drover';

test.each([
  [`${CLI} done --status pass --summary "all good; really"`, 'drover'],
  [`${CLI} ticket cancel S-1`, 'exec'], [`cd /x && ${CLI} done --status pass --summary x`, 'exec'],
  ['ls -la src', 'read'], ['git status && git diff', 'read'], ['rg TODO | head -5', 'read'],
  ['git add -A && git commit -m "x"', 'commit'], ['npm test', 'exec'], ['git checkout -- a.ts', 'exec'],
  ['find . -name "*.ts" -delete', 'exec'], ['rg --pre ./x.sh foo', 'exec'], ['git grep -O./x.sh foo', 'exec'], ['git diff --output=/tmp/f', 'exec'], ['sort -o out in', 'exec'], ['sort in', 'read'], ['cat $(echo x)', 'exec'], ['FOO=1 ls', 'exec'], ['echo hi > f', 'exec'], ['ls &', 'exec'],
] as [string, ShellClass][])('%s is %s', (cmd, cls) => expect(classify(cmd, CLI)).toBe(cls));

test.each([
  ['ls', [['ls']]], ['  ls   -la\tsrc  ', [['ls', '-la', 'src']]], ['a && b || c ; d | e\nf', [['a'], ['b'], ['c'], ['d'], ['e'], ['f']]],
  [`echo 'a b' "c d" e'f'"g"`, [['echo', 'a b', 'c d', 'efg']]], [`echo '' ""`, [['echo', '', '']]],
  [`echo "a \\"b\\" \\\\ c"`, [['echo', 'a "b" \\ c']]], [`echo 'a;b&&c|d$e\`f>g'`, [['echo', 'a;b&&c|d$e`f>g']]],
  ['echo "a\\\nb"', [['echo', 'ab']]], ['echo "a\nb"', [['echo', 'a\nb']]], ['ls;', [['ls']]], ['ls\n\n', [['ls']]], ['', []], ['  \n ', []],
  ['rg "a|b" src', [['rg', 'a|b', 'src']]], ['ls *.ts ~/x', [['ls', '*.ts', '~/x']]],
] as [string, string[][]][])('%j splits', (cmd, want) => expect(split(cmd)).toEqual(want));

test.each([
  'echo $HOME', 'echo "$HOME"', 'echo `ls`', 'echo "`ls`"', 'echo $(ls)', 'cat < f', 'echo x > f', 'echo x >> f', 'ls 2>&1', 'ls &', 'ls & ls', 'ls |& cat',
  '(ls)', '{ ls; }', 'echo {a,b}', 'ls\\ -la', 'git pu\\sh', 'git \\\npush', 'echo "open', "echo 'open", 'FOO=1 ls', 'ls && FOO=1 ls', 'FOO+=1 ls', '"FOO=1" ls',
  'cat <<EOF\nx\nEOF', 'ls &&& ls', 'a=b',
])('%j cannot be split', cmd => expect(split(cmd)).toBeNull());

// The read class neither writes a file nor runs a program.
test.each([
  'sed -i s/a/b/ f', 'sed -n 1p f', `awk 'BEGIN{system("id")}'`, 'awk 1 f', 'tee f', 'cat a | tee b', 'less f', 'less +!id f', 'more f', 'vim f', 'man ls',
  'find . -exec rm x +', 'find . -execdir id +', 'find . -ok id +', 'find . -okdir id +', 'find . -fprint out', 'find . -fprintf out %p', 'find . -fprint0 out',
  'find . -fls out', 'find . -delete', 'rg --pre=./x.sh foo', 'rg --pre-glob "*.pdf" foo', 'rg --hostname-bin ./x foo', 'rg --pr ./x.sh foo',
  'git grep --open-files-in-pager=./x.sh foo', 'git grep --open-files-in-pager foo', 'git grep --open ./x.sh foo', 'git grep -nO./x.sh foo', 'git grep -O foo',
  'git diff --ext-diff', 'git diff --ext', 'git show --ext-diff HEAD', 'git log -p --ext-diff', 'git log --output=f', 'git log --out=f', 'git show --output f',
  'git diff --outp f', 'git diff --o=f', 'sort --output=f in', 'sort --output f in', 'sort --o f in', 'sort -uo f in', 'sort -ro f', 'sort --compress-program=sh in',
  'sort --comp sh in', 'tree -o f', 'tree -ao f', 'tree -R -L 1', 'file -C -m x', 'file --compile -m x', 'uniq in out', 'uniq -c in out',
  `jq -n env`, `jq -n '$ENV.HOME'`, `jq '.a | env.TOKEN' f`, 'cat --pager ./x.sh f', 'cat --pager=./x.sh f', 'cat --pag ./x.sh f',
  'echo hi > f', 'echo hi >> f', 'cat a > b', 'ls 2> f', 'cat f | sh', 'cat f | bash -s', 'echo ls | zsh', 'ls | xargs cat', 'ls; npm test', 'ls\nnpm test',
  // git, before the sub-command, takes options that run programs
  'git -c core.pager=./x.sh log', 'git -c core.fsmonitor=./x.sh status', 'git -C . status', 'git --no-pager log', 'git --git-dir=.git status', 'git',
  'git config user.name', 'git stash', 'git branch', 'git fetch', 'git remote -v', 'git worktree list', 'git log --pretty=oneline',
  // not the command it looks like
  '/bin/cat f', './ls', '../ls', 'LS', 'ls\\', 'cat\0f', '"ls -la"', "'cat' f | 'sh'",
  // wrappers and interpreters cannot be judged
  'command ls', 'builtin echo x', 'exec ls', 'env ls', 'env -i ls', 'nohup ls', 'time ls', 'timeout 5 ls', 'nice ls', 'xargs cat', 'sudo ls', 'eval ls',
  'sh -c "ls"', 'bash -lc "ls"', `zsh -c 'ls "a b"'`, `bash -c "bash -c 'ls'"`, 'python -c "print(1)"', 'python3 x.py', 'node -e 1', 'perl -e 1', 'ruby -e 1',
  'bun run x', 'bun test', 'npx x', 'make', 'cargo test', 'go test ./...',
  // a push hidden in a file needs `run_tests` like any program
  './push.sh', 'sh push.sh', 'bash ./push.sh', 'source push.sh', '. push.sh', '. ./push.sh', 'chmod +x push.sh && ./push.sh',
  'echo "$(ls)"', 'echo `ls`', '(ls)', '{ ls; }', 'ls $HOME', 'cat <<EOF\nx\nEOF', 'cat <<< x', 'ls "open', '', '   ', '\n',
  'cd src', 'cd src && ls', 'pushd src', 'export A=1', 'A=1', 'touch f', 'mkdir d', 'cp a b', 'mv a b', 'ln -s a b', 'rm f', 'chmod +x f', 'kill 1', 'curl x', 'wget x',
  'printf x', 'printenv', 'env', 'set', 'dd if=a of=b', 'install a b', 'patch -p1', 'open f', 'osascript -e x', 'tar xf a', 'unzip a', 'git apply x', 'git am x',
])('%j needs run_tests', cmd => expect(classify(cmd, CLI)).toBe('exec'));

test.each([
  'ls', 'ls -la src', 'ls;', 'ls\n', 'cat a b', 'head -n 5 f', 'tail -20 f', 'wc -l f', 'rg -n "a b" src', 'rg TODO -g "*.ts"', 'grep -rn "a|b" .', 'grep -o x f',
  'find . -name "*.ts" -type f', 'find src -newer f', 'tree -L 2', 'tree -a', 'stat f', 'file f', 'diff a b', 'diff -ru a b', 'sort -u in', 'sort -k2,2n in',
  'sort in | uniq -c | sort -rn | head', 'uniq in', 'uniq -c in', 'cut -d: -f1 f', 'jq .name package.json', `jq -r '.a | .b' f`, 'pwd', 'echo "a; b && c | d"',
  'which git', 'basename a/b', 'dirname a/b', 'realpath .', 'true', 'test -f a', 'git status', 'git status --porcelain', 'git diff', 'git diff -- src',
  'git diff --stat HEAD~1', 'git diff --cached', 'git diff --no-ext-diff', 'git log --oneline -5', 'git log -p --format=%H', 'git show HEAD:src/a.ts',
  'git blame -L 1,5 f', 'git rev-parse HEAD', 'git ls-files', 'git grep -n foo', 'git cat-file -p HEAD', 'cat a | head -5 | wc -l', 'git status && ls || pwd',
])('%j only reads', cmd => expect(classify(cmd, CLI)).toBe('read'));

test.each(['git add .', 'git add -A', 'git commit -m "a b"', 'git add src && git commit -m x', 'git status && git commit -m x', 'git commit --amend'])
  ('%j is a commit', cmd => expect(classify(cmd, CLI)).toBe('commit'));

test.each([
  `${CLI} done --status pass --summary x`, `${CLI} ask --type question --title "May I git push?"`, `"${CLI}" done`, `'${CLI}' ask`,
  `${CLI} done --status pass --summary 'it; works && well | $HOME \`x\`'`, `  ${CLI}   done  `, `${CLI} done --summary "two\nlines"`,
])('%j is the drover command', cmd => expect(classify(cmd, CLI)).toBe('drover'));

test.each([
  CLI, `${CLI} context`, `${CLI} hook`, `${CLI} ticket start S-1`, `${CLI}x done`, `${CLI}/../drover done`, 'drover done', `./drover done`, `${CLI} done; git push`,
  `${CLI} done\ngit push`, `${CLI} done && ls`, `ls && ${CLI} done`, `${CLI} done | sh`, `${CLI} done $(git push)`, `${CLI} done "$(git push)"`,
  `${CLI} done \`git push\``, `${CLI} done > /x`, `${CLI} done &`, `X=1 ${CLI} done`, `env ${CLI} done`, `sh -c "${CLI} done"`, `${CLI} DONE`, `${CLI} "done x"`,
  `${CLI} done --summary "open`,
])('%j is not the drover command', cmd => expect(classify(cmd, CLI)).toBe('exec'));

test('a script given as one word is read too; what cannot be read is marked', () => {
  expect(parse(`bash -c "cd x && bash -c 'rm -rf y'"`, '/w').commands).toEqual([
    ['bash', '-c', "cd x && bash -c 'rm -rf y'"], ['cd', 'x'], ['bash', '-c', 'rm -rf y'], ['rm', '-rf', 'y']]);
  expect(parse('ls src', '/w').opaque).toBe(false);
  for (const c of ['ls $X', 'ls `x`', 'ls > f', `sh -c 'ls > f'`, `sh -c 'echo $X'`, 'ls "open']) expect(parse(c, '/w').opaque).toBe(true);
});

test('relative paths are taken from the working directory and from wherever a cd leads', () => {
  expect(parse('cd a && cd ../b && rm x', '/w').bases).toEqual(['/w', '/w/a', '/w/a/../b']);
  expect(parse('cd /tmp; rm x', '/w').bases).toEqual(['/w', '/tmp']);
  expect(parse('cd /nowhere-drover/a && cat k', '/w').paths).toContain('/nowhere-drover/a/k');
  expect(parse('cat --file=/nowhere-drover/k -o/nowhere-drover/o "x:/nowhere-drover/p"', '/w').paths)
    .toEqual(expect.arrayContaining(['/nowhere-drover/k', '/nowhere-drover/o', '/nowhere-drover/p']));
});

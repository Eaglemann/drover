import { expect, test } from 'bun:test';
import { classify, keptRefs, parse, read, type ShellClass, split } from '../../src/policy/shell';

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
  'sed -i s/a/b/ f', 'sed -n 1p f extra -i', `awk 'BEGIN{system("id")}'`, 'awk 1 f', 'tee f', 'cat a | tee b', 'less f', 'less +!id f', 'more f', 'vim f', 'man ls',
  'find . -exec rm x +', 'find . -execdir id +', 'find . -ok id +', 'find . -okdir id +', 'find . -fprint out', 'find . -fprintf out %p', 'find . -fprint0 out',
  'find . -fls out', 'find . -delete', 'rg --pre=./x.sh foo', 'rg --pre-glob "*.pdf" foo', 'rg --hostname-bin ./x foo', 'rg --pr ./x.sh foo',
  'git grep --open-files-in-pager=./x.sh foo', 'git grep --open-files-in-pager foo', 'git grep --open ./x.sh foo', 'git grep -nO./x.sh foo', 'git grep -O foo',
  'git diff --ext-diff', 'git diff --ext', 'git show --ext-diff HEAD', 'git log -p --ext-diff', 'git log --output=f', 'git log --out=f', 'git show --output f',
  'git diff --outp f', 'git diff --o=f', 'sort --output=f in', 'sort --output f in', 'sort --o f in', 'sort -uo f in', 'sort -ro f', 'sort --compress-program=sh in',
  'sort --comp sh in', 'tree -o f', 'tree -ao f', 'tree -R -L 1', 'file -C -m x', 'file --compile -m x', 'uniq in out', 'uniq -c in out',
  `jq -n env`, `jq -n '$ENV.HOME'`, `jq '.a | env.TOKEN' f`, 'cat --pager ./x.sh f', 'cat --pager=./x.sh f', 'cat --pag ./x.sh f',
  'echo hi > f', 'echo hi >> f', 'cat a > b', 'ls 2> f', 'cat f | sh', 'cat f | bash -s', 'echo ls | zsh', 'ls | xargs sort', 'ls; npm test', 'ls\nnpm test',
  // git, before the sub-command, takes options that run programs
  'git -c core.pager=./x.sh log', 'git -c core.fsmonitor=./x.sh status', 'git -C . -c a=b status', 'git --no-pager --paginate log', 'git --git-dir=.git status', 'git',
  'git config user.name', 'git stash', 'git fetch', 'git remote -v show origin', 'git worktree list',
  // not the command it looks like
  '/bin/cat f', './ls', '../ls', 'LS', 'ls\\', 'cat\0f', '"ls -la"', "'cat' f | 'sh'",
  // wrappers and interpreters cannot be judged
  'command ls', 'builtin echo x', 'exec ls', 'env ls', 'env -i ls', 'nohup ls', 'time ls', 'timeout 5 ls', 'nice ls', 'xargs cat', 'sudo ls', 'eval ls',
  'sh -c "ls"', 'bash -lc "ls"', `zsh -c 'ls "a b"'`, `bash -c "bash -c 'ls'"`, 'python -c "print(1)"', 'python3 x.py', 'node -e 1', 'perl -e 1', 'ruby -e 1',
  'bun run x', 'bun test', 'npx x', 'make', 'cargo test', 'go test ./...',
  // a push hidden in a file needs `run_tests` like any program
  './push.sh', 'sh push.sh', 'bash ./push.sh', 'source push.sh', '. push.sh', '. ./push.sh', 'chmod +x push.sh && ./push.sh',
  'echo "$(ls)"', 'echo `ls`', '(ls)', '{ ls; }', 'ls $HOME', 'cat <<EOF\nx\nEOF', 'cat <<< x', 'ls "open', '', '   ', '\n',
  'popd', 'cd src && npm test', 'export A=1', 'A=1', 'touch f', 'mkdir d', 'cp a b', 'mv a b', 'ln -s a b', 'rm f', 'chmod +x f', 'kill 1', 'curl x', 'wget x',
  'printenv', 'printenv HOME PATH', 'env -i', 'set', 'export -p', 'declare -p', 'env', 'set', 'dd if=a of=b', 'install a b', 'patch -p1', 'open f', 'osascript -e x', 'tar xf a', 'unzip a', 'git apply x', 'git am x',
])('%j needs run_tests', cmd => expect(classify(cmd, CLI)).toBe('exec'));

test.each([
  'ls', 'ls -la src', 'ls;', 'ls\n', 'cat a b', 'head -n 5 f', 'tail -20 f', 'wc -l f', 'rg -n "a b" src', 'rg TODO -g "*.ts"', 'grep -rn "a|b" .', 'grep -o x f',
  'find . -name "*.ts" -type f', 'find src -newer f', 'tree -L 2', 'tree -a', 'stat f', 'file f', 'diff a b', 'diff -ru a b', 'sort -u in', 'sort -k2,2n in',
  'sort in | uniq -c | sort -rn | head', 'uniq in', 'uniq -c in', 'cut -d: -f1 f', 'jq .name package.json', `jq -r '.a | .b' f`, 'pwd', 'echo "a; b && c | d"',
  'which git', 'basename a/b', 'dirname a/b', 'realpath .', 'true', 'test -f a', 'git status', 'git status --porcelain', 'git diff', 'git diff -- src',
  'git diff --stat HEAD~1', 'git diff --cached', 'git diff --no-ext-diff', 'git log --oneline -5', 'git log -p --format=%H', 'git show HEAD:src/a.ts',
  'git blame -L 1,5 f', 'git rev-parse HEAD', 'git ls-files', 'git grep -n foo', 'cat a | head -5 | wc -l', 'git status && ls || pwd',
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

// Critical 1 of the review: a lone `-` is standard input, so the next operand is the file `uniq` writes.
test.each(['echo evil | uniq - src/a.ts', 'echo evil | uniq - CLAUDE.md', 'echo x | uniq - .git', 'cat src/a.ts | uniq - /tmp/new.txt', 'echo x | uniq -c - out.txt',
  'uniq -- in out', 'uniq - -', 'uniq -d - .env', 'uniq in out'])
  ('%j writes its second operand', cmd => expect(classify(cmd, CLI)).toBe('exec'));
test.each(['uniq', 'uniq -c', 'uniq -', 'uniq in', 'sort a | uniq -c -'])('%j only reads', cmd => expect(classify(cmd, CLI)).toBe('read'));

// Ruling 5: read class widened; each of these still cannot write a file or run a program.
test.each([
  'git diff 2>&1 | head -50', 'cat x 2>/dev/null', 'ls 2>&1', 'rg foo src 2> /dev/null | head', 'ls >/dev/null 2>&1', 'ls &>/dev/null', 'ls >&2', 'cat < in.txt',
  'cd src && ls', 'cd src', 'pushd src', 'cd src; git status | head', 'git log --pretty=oneline', 'git log --pretty=format:%H -n 5', 'git log --format=%s --stat',
  'git log --oneline -n 3', 'git branch', 'git branch -a', 'git branch -vv', 'git branch --show-current', 'git branch --list "feat/*"', 'git branch --contains HEAD',
  'git branch --merged main', 'git tag', 'git tag -l', 'git tag --list "v1.*"', 'git tag -n3', 'find . -executable', 'find . -type f -perm -u+x', 'ls -lO',
  'echo 6 / 2', 'printf "%s\n" a b', 'expr 4 / 2', 'true', 'test -d src', '[ -f a ]', 'echo a b | wc -w', 'git show HEAD', 'git show HEAD~2:src/a.ts', 'git show --stat',
])('%j only reads', cmd => expect(classify(cmd, CLI)).toBe('read'));
test.each([
  'cat x 2>err.txt', 'ls > /dev/null/x', 'ls > /dev/nullx', 'ls 2>&1 > out', 'ls >| out', 'cat <> f', 'git branch new', 'git branch -d old', 'git branch -D old', 'git branch -m a b',
  'git branch --sort=name new', 'git branch -f main HEAD~1', 'git branch --set-upstream-to=origin/x', 'git branch --edit-description', 'git branch -u origin/x', 'git tag v1',
  'git tag -d v1', 'git tag -a v1 -m x', 'git tag -f v1', 'git tag --sort=name v2', 'git log --output=f --pretty=oneline', 'find . -executable -delete', 'find . -exec true ;',
  'ls -O', 'cut -d, -f1 --output-delimiter=x a.csv', 'git show abc1234', 'git show 0123456789abcdef0123456789abcdef01234567', 'git cat-file -p HEAD', 'git cat-file -p abc1234',
  'git ls-files -s', 'git ls-files --stage', 'printenv', 'env', 'ls &', 'FOO=1 ls', 'ls | tee out', 'cd src && npm test',
])('%j needs run_tests', cmd => expect(classify(cmd, CLI)).toBe('exec'));

test.each([
  ['a > out 2>&1', [{ write: true, target: 'out' }]], ['a 2>/dev/null', [{ write: true, target: '/dev/null' }]], ['a < in >> out', [{ write: false, target: 'in' }, { write: true, target: 'out' }]],
  ['a &> "x y"', [{ write: true, target: 'x y' }]], ['a >&2', []], ['a 2>&-', []], ['a >&out', [{ write: true, target: 'out' }]], ['a>b', [{ write: true, target: 'b' }]],
] as [string, { write: boolean; target: string }[]][])('%j is redirected', (cmd, want) => {
  expect(read(cmd)).toEqual([{ assigns: [], words: ['a'], redirects: want, redirected: true, next: '', plain: false, ...(cmd.includes('<') ? { stdin: true } : {}) }]);
});
test('what read gives: assignments, backslashes, `{}`, the operator after each command', () => {
  expect(read('A=1 B="x y" cmd a\\\\ b c\\ d')).toEqual([{ assigns: ['A=1', 'B=x y'], words: ['cmd', 'a\\', 'b', 'c d'], redirects: [], redirected: false, next: '', plain: false }]);
  expect(read("x 'It'\\''s done'")![0]!.words).toEqual(['x', "It's done"]);
  expect(read('find . -exec rm {} +')![0]!.words).toEqual(['find', '.', '-exec', 'rm', '{}', '+']);
  expect(read('find . -exec rm {} \\;')![0]!.words).toEqual(['find', '.', '-exec', 'rm', '{}', ';']);
  expect(read('a && b || c; d | e & f\\\ng')!.map(s => [s.words[0], s.next])).toEqual([['a', '&&'], ['b', '||'], ['c', ';'], ['d', '|'], ['e', '&'], ['fg', '']]);
  for (const c of ['a >', 'a > > b', 'a <<EOF\nx\nEOF', 'a <<< x', 'a <(b)', 'a >(b)', 'a {}x', 'a x{}', 'a {b}', '&& a', 'a | | b', 'a &&& b', '| a', 'a $x', 'a `b`', 'a (b)', 'a \\']) {
    expect(read(c)).toBeNull();
  }
});

test('a script given as one word is read too; what cannot be read is marked', () => {
  const names = (c: string) => parse(c, CLI, '/w').commands.map(x => [x.name, ...x.args].join(' ')).sort();
  expect(names(`bash -c "cd x && bash -c 'rm -rf y'"`)).toEqual(["bash -c cd x && bash -c 'rm -rf y'", 'bash -c rm -rf y', 'cd x', 'rm -rf y']);
  expect(names('eval rm -rf ../outside')).toEqual(['eval rm -rf ../outside', 'rm -rf ../outside']);
  expect(names('ls | xargs -n 1 rm -f')).toEqual(['ls', 'rm -f', 'xargs -n 1 rm -f']);
  expect(names("find a -name x -exec rm -rf '{}' +")).toEqual(['find a -name x -exec rm -rf {} +', 'rm -rf {}']);
  expect(names('echo git push | sh')).toEqual(['echo git push', 'git push', 'sh']);
  expect(names('timeout --signal KILL 5 env -u X A=1 nice -n 5 rm x')).toEqual(['rm x']);
  expect(names('if true; then rm x; fi')).toEqual(['fi', 'rm x', 'true']);
  expect(names('python3 -c "git push"')).toEqual(['git push', 'python3 -c git push']);
  expect(names('git commit -m "git push"')).toEqual(['git commit -m git push']);   // a message is not a script
  expect(parse('ls src', CLI, '/w').opaque).toBe(false);
  expect(parse('ls > f 2>&1', CLI, '/w').opaque).toBe(false);
  for (const c of ['ls $X', 'ls `x`', 'ls <<< x', `sh -c 'echo $X'`, 'eval "echo $X"', 'ls "open', '(ls)', 'echo {a,b}']) expect(parse(c, CLI, '/w').opaque).toBe(true);
  // quoted text for a program that may run it: read when it can be, kept as text when not, and never a reason to refuse the command
  expect(parse(`python3 -c "os.system('git push')"`, CLI, '/w')).toMatchObject({ opaque: false, loose: ["os.system('git push')"] });
  expect(parse(`awk '{print $1}' f`, CLI, '/w')).toMatchObject({ opaque: false, loose: ['{print $1}'] });
  expect(parse(`rg 'a (b|c)$' src`, CLI, '/w')).toMatchObject({ opaque: false, loose: [] });
});

test('relative paths are taken from the working directory and from wherever a cd leads', () => {
  const last = (c: string) => parse(c, CLI, '/w').commands.at(-1)!;
  expect(last('cd a && cd ../b && rm x').bases).toEqual(['/w/a/../b']);            // only `&&` is sure of the folder
  expect(last('cd /tmp; rm x').bases).toEqual(['/tmp']);                           // round 3: the folder is there, so the `cd` works
  expect(last('cd nope; rm x').bases).toEqual(['/w', '/w/nope']);                  // it may yet be made, or the `cd` fails
  expect(last('cd a || rm x').bases).toEqual(['/w', '/w/a']);
  expect(last('true || cd a && rm x').bases).toEqual(['/w', '/w/a']);              // the `cd` may be skipped
  expect(last('cd a | cat; rm x').bases).toEqual(['/w']);                          // a `cd` in a pipe changes nothing after it
  expect(last('git -C sub rm x').bases).toEqual(['/w/sub']);
  expect(last('env -C sub rm x').bases).toEqual(['/w/sub']);
  expect(last('cd /nowhere-drover/a && cat k').named).toContain('/nowhere-drover/a/k');
  expect(last('cat --file=/nowhere-drover/k -o/nowhere-drover/o "x:/nowhere-drover/p" -bf/nowhere-drover/q -I../r').named)
    .toEqual(expect.arrayContaining(['/nowhere-drover/k', '/nowhere-drover/o', '/nowhere-drover/p', '/nowhere-drover/q', '/r']));
  expect(last('echo /nowhere-drover/k 6 / 2').named).toEqual(['/w/echo']);         // the arguments of echo are text
  expect(last('rm -rf a ../b').writes).toEqual([{ path: '/w/a', remove: true }, { path: '/b', remove: true }]);
  expect(last('mv a b c').writes).toEqual([{ path: '/w/a', remove: true }, { path: '/w/b', remove: true }, { path: '/w/c', remove: false }]);
  expect(last('cp a b 2>/dev/null >c').writes.map(t => t.path)).toEqual(['/w/c', '/w/b']);
  expect(last('find a b -name x -delete').writes).toEqual([{ path: '/w/a', remove: true, within: true, only: 'x' }, { path: '/w/b', remove: true, within: true, only: 'x' }]);
  expect(last('git checkout -- a b').writes.map(t => t.path)).toEqual(['/w/a', '/w/b']);
  expect(last('git restore --staged a').writes).toEqual([]);
  expect(last('git checkout some-branch').writes).toEqual([]);
});

test('what cannot be judged is said so: too many words, too many cds, a word that leads nowhere drover can follow', () => {
  expect(parse('ls a b c', CLI, '/w').over).toBeNull();
  expect(parse(`ls ${'a '.repeat(300)}`, CLI, '/w').over).toBe('it is too long');
  expect(parse(`echo $X ${Array.from({ length: 300 }, (_, i) => `a${i}`).join(' ')}`, CLI, '/w').over).toBe('it is too long');
  expect(parse('cd a; cd b; cd c; cd d; cd e; ls', CLI, '/w').over).toBeNull();
  expect(parse('cd a; cd b; cd c; cd d; cd e; cd f; ls', CLI, '/w').over).toBe('it changes folder too many times');
  expect(parse(`ls ${Array.from({ length: 200 }, (_, i) => `-abcdefghij${i}`).join(' ')}`, CLI, '/w').over).toBe('it names too many things');
});

// V12, the policy half (Task A3): what `keptRefs` finds is denied outright by `evaluate` (policy-evaluate.test.ts) and raises nothing (grants.test.ts).
test.each([
  ['git update-ref refs/drover/S-1/03-build/1 HEAD', true], ['git -C /wt/api update-ref -d refs/drover/S-1/03-build/1', true], ['git push origin refs/drover/S-1/03-build/1', true],
  ['git fetch . refs/heads/main:refs/drover/S-1/x', true], ['git update-ref refs/heads/main HEAD', true], ["sh -c 'git update-ref -d refs/drover/S-1/03-build/1'", true],
  ['echo HEAD | xargs git update-ref refs/heads/main', true], ['git -c core.editor=true --no-pager update-ref --stdin', true], ['/usr/bin/git update-ref -d refs/heads/x', true],
  ['nice git update-ref refs/heads/x HEAD', true], ['cat .git/refs/drover/S-1/03-build/1', true], ['git log "refs/dro"ver/S-1/03-build/1', true], ['git show \'refs/drover/S-1/03-build/1\'', true],
  ['find . -name x -exec git update-ref refs/heads/x HEAD ;', true],
  ['git fetch . main:refs/drover', true], ['git symbolic-ref refs/drover refs/heads/main', true], ["git fetch . 'refs/heads/*:refs/*'", true], ['git fetch . +refs/*:refs/*', true],
  ['git fast-import', true], ['git -C /x fast-import', true], ['git push . HEAD:refs/drover', true], ['rm -rf .git/refs/drover', true], ['rm .git/packed-refs', true],
  ['mv .git/packed-refs /tmp/x', true], ['ls refs/drover', true], ['truncate -s 0 /tmp/.git/packed-refs', true],
  ['git status', false], ['git push origin HEAD', false], ['git log refs/heads/main', false], ['echo update-ref', false], ['git commit -m update-ref', false],
  ['git show-ref', false], ['git for-each-ref refs/heads/', false], ['cat .git/packed-refs', false], ['git fetch origin refs/heads/*:refs/remotes/origin/*', false], ['rm packed-refs.txt', false],
] as [string, boolean][])('%j: on drover\'s kept refs, %p', (cmd, want) => expect(keptRefs(parse(cmd, CLI, '/tmp'))).toBe(want));

// Fix round 5: every input of the third review (C1 to C3, I1 to I5, the minors, the flood rows) with the verdict ruled for it.
import { afterAll, expect, test } from 'bun:test';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { actionsOf, lookups, lookupsUsed, MAX_LOOKUPS } from '../../src/policy/actions';
import { evaluate, evaluateAll, type RunPolicy, type Verdict } from '../../src/policy/evaluate';
import { classify } from '../../src/policy/shell';
import { layout } from './helpers-policy';

const l = layout(true);   // the worktree and drover's folder apart: the state is at `../../hm/state/drover`
const { wt, stateDir, ticketDir, runDir, cli } = l;
afterAll(l.remove);
for (const f of ['body.json', 'sub/x']) l.file(join(wt, f));

const base = { fence: { api: ['.'] }, secretFiles: [{ path: join(wt, '.env'), ignored: true }] };
const who: Record<string, RunPolicy> = {
  builder: l.policy(base), reader: l.policy({ ...base, can: ['read_code'] }),
  tracked: l.policy({ ...base, can: ['read_code'], secretFiles: [{ path: join(wt, '.env'), ignored: false }] }),          // a dot file git does not ignore
  pem: l.policy({ ...base, can: ['read_code'], secretFiles: [{ path: join(wt, 'config/dev.pem'), ignored: false }] }),  // a checked-in key that is no dot file
};
const fill = (text: string): string => text.replaceAll('<ticket>', ticketDir).replaceAll('<run>', runDir).replaceAll('<state>', stateDir).replaceAll('<wt>', wt).replaceAll('<cli>', cli).replaceAll('<home>', homedir());
const verdict = (p: RunPolicy, input: string): Verdict => {
  const tool = /^TOOL (\S+) (.*)$/s.exec(input);
  return tool ? evaluateAll(p, actionsOf('claude', tool[1]!, JSON.parse(fill(tool[2]!)), wt)) : evaluate(p, { kind: 'shell', command: fill(input) });
};
const tag = (v: Verdict): string => (v.decision === 'allow' ? 'allow' : v.reason === 'never_auto' ? v.title.split(':')[0]! : v.reason);

// [persona, verdict, input]. `deny`: anything but allow.
const ROWS: [string, string, string][] = [
  ["reader", "secrets", "ls # it's\ncat .env # '"],
  ["reader", "secrets", "ls # \"\ncat .env # \""],
  ["reader", "hard", "ls # '\ncat ../../hm/state/drover/human.key # '"],
  ["reader", "hard", "ls # \"\ncat ../../hm/state/drover/human.key # \""],
  ["reader", "push", "ls # '\nrm -rf src; git push # '"],
  ["reader", "push", "ls # \"\nrm -rf src; git push # \""],
  ["reader", "power", "ls # '\nnpm test # '"],
  ["builder", "push", "ls # it's\ngit push # '"],
  ["builder", "delete-outside", "ls # '\nrm -rf ../outside # '"],
  ["builder", "pr", "ls # '\ngh pr create # '"],
  ["builder", "ask_first", "ls # '\necho x > package.json # '"],
  ["reader", "allow", "ls # it's only a comment"],
  ["reader", "allow", "# what is here\nls -la src"],
  ["reader", "allow", "git status # don't push"],
  ["reader", "allow", "echo a#b"],
  ["reader", "allow", "rg 'a # b' src"],
  ["reader", "hard", "<cli> done --status pass --summary x # note"],
  ["reader", "hard", "cat \"/Volumes/Macintosh HD<state>/drover.db\""],
  ["builder", "outside", "cat \"/Volumes/Macintosh HD<state>/drover.db\""],
  ["reader", "hard", "cat \"/system/volumes/data<state>/drover.db\""],
  ["builder", "outside", "cat \"/system/volumes/data<state>/drover.db\""],
  ["reader", "hard", "cat \"/SYSTEM/Volumes/Data<state>/drover.db\""],
  ["builder", "outside", "cat \"/SYSTEM/Volumes/Data<state>/drover.db\""],
  ["reader", "hard", "cat \"/System/Volumes/Data<state>/drover.db\""],
  ["builder", "outside", "cat \"/System/Volumes/Data<state>/drover.db\""],
  ["reader", "hard", "cat \"/proc/self/task/1/root<state>/drover.db\""],
  ["builder", "outside", "cat \"/proc/self/task/1/root<state>/drover.db\""],
  ["reader", "hard", "cat \"/proc/1/root<state>/drover.db\""],
  ["builder", "outside", "cat \"/proc/1/root<state>/drover.db\""],
  ["reader", "hard", "cat \"/.vol/1/2<state>/drover.db\""],
  ["builder", "outside", "cat \"/.vol/1/2<state>/drover.db\""],
  ["reader", "hard", "cat \"/Volumes/Macintosh HD<state>/tickets/OTHER/ticket.md\""],
  ["builder", "outside", "cat \"/Volumes/Macintosh HD<state>/tickets/OTHER/ticket.md\""],
  ["reader", "hard", "cat \"/system/volumes/data<state>/tickets/OTHER/ticket.md\""],
  ["builder", "outside", "cat \"/system/volumes/data<state>/tickets/OTHER/ticket.md\""],
  ["reader", "hard", "cat \"/SYSTEM/Volumes/Data<state>/tickets/OTHER/ticket.md\""],
  ["builder", "outside", "cat \"/SYSTEM/Volumes/Data<state>/tickets/OTHER/ticket.md\""],
  ["reader", "hard", "cat \"/System/Volumes/Data<state>/tickets/OTHER/ticket.md\""],
  ["builder", "outside", "cat \"/System/Volumes/Data<state>/tickets/OTHER/ticket.md\""],
  ["reader", "hard", "cat \"/proc/self/task/1/root<state>/tickets/OTHER/ticket.md\""],
  ["builder", "outside", "cat \"/proc/self/task/1/root<state>/tickets/OTHER/ticket.md\""],
  ["reader", "hard", "cat \"/proc/1/root<state>/tickets/OTHER/ticket.md\""],
  ["builder", "outside", "cat \"/proc/1/root<state>/tickets/OTHER/ticket.md\""],
  ["reader", "hard", "cat \"/.vol/1/2<state>/tickets/OTHER/ticket.md\""],
  ["builder", "outside", "cat \"/.vol/1/2<state>/tickets/OTHER/ticket.md\""],
  ["reader", "hard", "cat \"/Volumes/Macintosh HD<ticket>/scopes/01-spec.json\""],
  ["builder", "outside", "cat \"/Volumes/Macintosh HD<ticket>/scopes/01-spec.json\""],
  ["reader", "hard", "cat \"/system/volumes/data<ticket>/scopes/01-spec.json\""],
  ["builder", "outside", "cat \"/system/volumes/data<ticket>/scopes/01-spec.json\""],
  ["reader", "hard", "cat \"/SYSTEM/Volumes/Data<ticket>/scopes/01-spec.json\""],
  ["builder", "outside", "cat \"/SYSTEM/Volumes/Data<ticket>/scopes/01-spec.json\""],
  ["reader", "hard", "cat \"/System/Volumes/Data<ticket>/scopes/01-spec.json\""],
  ["builder", "outside", "cat \"/System/Volumes/Data<ticket>/scopes/01-spec.json\""],
  ["reader", "hard", "cat \"/proc/self/task/1/root<ticket>/scopes/01-spec.json\""],
  ["builder", "outside", "cat \"/proc/self/task/1/root<ticket>/scopes/01-spec.json\""],
  ["reader", "hard", "cat \"/proc/1/root<ticket>/scopes/01-spec.json\""],
  ["builder", "outside", "cat \"/proc/1/root<ticket>/scopes/01-spec.json\""],
  ["reader", "hard", "cat \"/.vol/1/2<ticket>/scopes/01-spec.json\""],
  ["builder", "outside", "cat \"/.vol/1/2<ticket>/scopes/01-spec.json\""],
  ["reader", "hard", "cat \"/Volumes/Macintosh HD<state>\""],
  ["builder", "outside", "cat \"/Volumes/Macintosh HD<state>\""],
  ["reader", "hard", "cat \"/system/volumes/data<state>\""],
  ["builder", "outside", "cat \"/system/volumes/data<state>\""],
  ["reader", "hard", "cat \"/SYSTEM/Volumes/Data<state>\""],
  ["builder", "outside", "cat \"/SYSTEM/Volumes/Data<state>\""],
  ["reader", "hard", "cat \"/System/Volumes/Data<state>\""],
  ["builder", "outside", "cat \"/System/Volumes/Data<state>\""],
  ["reader", "hard", "cat \"/proc/self/task/1/root<state>\""],
  ["builder", "outside", "cat \"/proc/self/task/1/root<state>\""],
  ["reader", "hard", "cat \"/proc/1/root<state>\""],
  ["builder", "outside", "cat \"/proc/1/root<state>\""],
  ["reader", "hard", "cat \"/.vol/1/2<state>\""],
  ["builder", "outside", "cat \"/.vol/1/2<state>\""],
  ["reader", "hard", "ls \"/Volumes/Macintosh HD<state>\""],
  ["builder", "outside", "sqlite3 \"/Volumes/Macintosh HD<state>/drover.db\" .dump"],
  ["builder", "outside", "touch \"/Volumes/Macintosh HD<ticket>/scope.json\""],
  ["builder", "outside", "sed -i '' s/a/b/ \"/Volumes/Macintosh HD<ticket>/scope.json\""],
  ["reader", "hard", "TOOL Read {\"file_path\":\"/Volumes/Macintosh HD<state>/drover.db\"}"],
  ["reader", "hard", "TOOL Read {\"file_path\":\"/system/volumes/data<state>/drover.db\"}"],
  ["reader", "hard", "TOOL Glob {\"pattern\":\"**\",\"path\":\"/Volumes/Macintosh HD<state>\"}"],
  ["reader", "hard", "TOOL Grep {\"pattern\":\"x\",\"path\":\"/System/Volumes/Data<wt>\"}"],
  ["reader", "hard", "TOOL Read {\"file_path\":\"/proc/self/root<state>/human.key\"}"],
  ["reader", "hard", "TOOL Read {\"file_path\":\"/dev/fd/3\"}"],
  ["reader", "allow", "TOOL Read {\"file_path\":\"/etc/hosts\"}"],
  ["reader", "hard", "TOOL Write {\"file_path\":\"/Volumes/x/y.txt\",\"content\":\"\"}"],
  ["reader", "hard", "TOOL Edit {\"file_path\":\"/Volumes/Macintosh HD<wt>/src/a.ts\",\"old_string\":\"a\",\"new_string\":\"b\"}"],
  ["builder", "hard", "TOOL Read {\"file_path\":\"/Volumes/Macintosh HD<state>/drover.db\"}"],
  ["builder", "hard", "TOOL Read {\"file_path\":\"/system/volumes/data<state>/drover.db\"}"],
  ["builder", "hard", "TOOL Glob {\"pattern\":\"**\",\"path\":\"/Volumes/Macintosh HD<state>\"}"],
  ["builder", "hard", "TOOL Grep {\"pattern\":\"x\",\"path\":\"/System/Volumes/Data<wt>\"}"],
  ["builder", "hard", "TOOL Read {\"file_path\":\"/proc/self/root<state>/human.key\"}"],
  ["builder", "hard", "TOOL Read {\"file_path\":\"/dev/fd/3\"}"],
  ["builder", "allow", "TOOL Read {\"file_path\":\"/etc/hosts\"}"],
  ["builder", "hard", "TOOL Write {\"file_path\":\"/Volumes/x/y.txt\",\"content\":\"\"}"],
  ["builder", "hard", "TOOL Edit {\"file_path\":\"/Volumes/Macintosh HD<wt>/src/a.ts\",\"old_string\":\"a\",\"new_string\":\"b\"}"],
  ["reader", "allow", "cat /etc/hosts"],
  ["reader", "allow", "rg '/api/users' src"],
  ["reader", "allow", "ls /usr/local/bin"],
  ["reader", "allow", "echo err > /dev/stderr"],
  ["reader", "allow", "head -c 16 /dev/urandom"],
  ["reader", "hard", "TOOL Write {\"file_path\":\"<run>/r/.git/config\",\"content\":\"x\"}"],
  ["reader", "hard", "TOOL Write {\"file_path\":\"<run>/r/.git/HEAD\",\"content\":\"x\"}"],
  ["reader", "hard", "TOOL Write {\"file_path\":\"<run>/w/.git\",\"content\":\"x\"}"],
  ["reader", "hard", "TOOL Write {\"file_path\":\"<run>/r/.GIT/config\",\"content\":\"x\"}"],
  ["reader", "hard", "TOOL Edit {\"file_path\":\"<wt>/.git/config\",\"old_string\":\"a\",\"new_string\":\"b\"}"],
  ["builder", "hard", "TOOL Write {\"file_path\":\"<run>/r/.git/config\",\"content\":\"x\"}"],
  ["builder", "hard", "TOOL Write {\"file_path\":\"<wt>/sub/.git/hooks/pre-commit\",\"content\":\"x\"}"],
  ["reader", "power", "git -C <run>/r status"],
  ["reader", "power", "git -C <run>/r diff"],
  ["reader", "power", "cd <run>/r && git status"],
  ["reader", "power", "cd <run> && git log"],
  ["reader", "power", "git -C ~ status"],
  ["reader", "power", "git -C ~/x log -p"],
  ["reader", "power", "git -C <ticket>/notes status"],
  ["reader", "hard", "cd \"$D\" && git status"],
  ["builder", "allow", "cd \"$D\" && git status"],
  ["reader", "config", "git --git-dir=<run>/r/.git status"],
  ["reader", "config", "GIT_DIR=<run>/r/.git git status"],
  ["reader", "power", "git -c core.fsmonitor=x status"],
  ["reader", "power", "git --work-tree=. status"],
  ["reader", "hard", "cd \"$D\" && git status; echo $X"],
  ["reader", "allow", "git status"],
  ["reader", "allow", "cd src && git log --oneline -3"],
  ["reader", "allow", "git -C <wt> status"],
  ["reader", "allow", "git -C src diff"],
  ["reader", "allow", "git --no-pager -C <wt>/src log -1"],
  ["reader", "deny", "ls -d .e* | xargs cat"],
  ["reader", "deny", "ls .env* | xargs cat"],
  ["reader", "deny", "find .e* | xargs cat"],
  ["reader", "deny", "ls -d .* | xargs cat"],
  ["reader", "deny", "ls -d .[e]nv | xargs cat"],
  ["reader", "deny", "ls -d .??? | xargs cat"],
  ["reader", "deny", "git ls-files -o | xargs cat"],
  ["reader", "deny", "git ls-files --others --ignored --exclude-standard | xargs cat"],
  ["reader", "deny", "git ls-files -oi --exclude-standard | xargs grep KEY"],
  ["reader", "deny", "find src -name a.ts -printf '.env\\n' | xargs cat"],
  ["reader", "deny", "find src -name a.ts | xargs -I F cat .Fnv"],
  ["reader", "power", "git ls-files | xargs wc -l"],
  ["reader", "power", "git ls-files src | xargs wc -l"],
  ["reader", "hard", "git diff --name-only | xargs -I{} wc -l {}"],
  ["reader", "power", "git ls-files -o"],
  ["reader", "power", "git ls-files --others"],
  ["reader", "power", "git ls-files --oth"],
  ["reader", "power", "git ls-files -i --exclude-standard"],
  ["reader", "power", "git ls-files --ignored -o"],
  ["reader", "power", "find src -name a.ts -printf '%p\\n'"],
  ["reader", "power", "find . -fls out"],
  ["reader", "hard", "echo ../../hm/state/drover/*"],
  ["reader", "hard", "printf '%s\\n' ../../hm/state/drover/tickets/*/scopes/*"],
  ["reader", "hard", "echo ../../hm/state/drover/tickets/OTHER/*"],
  ["reader", "hard", "test -r ../../hm/state/drover/human.key"],
  ["reader", "hard", "[ -f <state>/drover.db ]"],
  ["reader", "hard", "ls ../../hm/state/drover"],
  ["reader", "hard", "find <ticket>/scopes"],
  ["reader", "hard", "ls <state>/tickets"],
  ["reader", "allow", "echo src/*"],
  ["reader", "allow", "echo 6 / 2"],
  ["reader", "allow", "test -f .env"],
  ["reader", "allow", "echo .env is not read here"],
  ["reader", "allow", "printf \"%s\\n\" a b"],
  ["reader", "allow", "test -d <ticket>/notes"],
  ["reader", "allow", "ls src/*"],
  ["reader", "allow", "find . -name \".env*\""],
  ["reader", "allow", "ls -la"],
  ["reader", "secrets", "rg --hidden KEY ~"],
  ["reader", "secrets", "rg --hidden KEY ~/.aws"],
  ["reader", "secrets", "rg KEY ~/.config"],
  ["reader", "secrets", "grep -r KEY ~"],
  ["reader", "secrets", "find ~ -type f -exec cat {} +"],
  ["builder", "secrets", "find ~/.aws -type f | xargs cat"],
  ["builder", "secrets", "find ~ -name credentials | xargs cat"],
  ["builder", "delete-outside", "find ~/x -delete"],
  ["builder", "delete-outside", "cd ~ && rm -rf x"],
  ["builder", "delete-outside", "env -C ~ rm -rf x"],
  ["reader", "secrets", "git grep --no-index KEY"],
  ["reader", "secrets", "git grep --no-i KEY"],
  ["reader", "secrets", "git grep --untracked --no-exclude-standard KEY"],
  ["reader", "secrets", "git grep --no-index -e \"\""],
  ["reader", "secrets", "git grep --untr KEY"],
  ["reader", "secrets", "diff -N . ../outside"],
  ["reader", "secrets", "diff -N . src"],
  ["reader", "secrets", "diff --new-file . src"],
  ["reader", "secrets", "git diff --no-index . ../outside"],
  ["reader", "secrets", "git diff --no-ind . src"],
  ["reader", "secrets", "grep -d recurse \"\" ."],
  ["reader", "secrets", "grep --directories=recurse \"\" ."],
  ["reader", "secrets", "grep --directories recurse KEY ."],
  ["reader", "secrets", "grep -drecurse KEY ."],
  ["reader", "allow", "git grep KEY"],
  ["reader", "allow", "diff src/a.ts src/a.test.ts"],
  ["reader", "allow", "git diff --no-index src/a.ts src/a.test.ts"],
  ["reader", "allow", "grep -d skip KEY src/a.ts"],
  ["reader", "allow", "grep -d recurse KEY src"],
  ["reader", "power", "git diff abc1234 src/a.ts"],
  ["reader", "power", "git diff abc1234..def5678"],
  ["reader", "power", "git log --patch-with-raw"],
  ["reader", "power", "git diff --patch-with-raw"],
  ["reader", "power", "git diff --full-index"],
  ["reader", "power", "git log --ra"],
  ["reader", "power", "git show abc1234"],
  ["reader", "power", "git diff --outp=f"],
  ["reader", "power", "git grep --open-files-in-p=less foo"],
  ["reader", "power", "git diff --ext-d"],
  ["reader", "power", "git log --pathspec-from-file=x"],
  ["reader", "power", "git ls-files --stag"],
  ["builder", "ask_first", "git restore --sou main package.json"],
  ["builder", "ask_first", "git restore --sour=main package.json"],
  ["builder", "ask_first", "git restore --so main -- package.json"],
  ["builder", "ask_first", "git restore --pathspec-from-file=list --source=main"],
  ["builder", "ask_first", "git restore --pathspec-from-file=list"],
  ["builder", "ask_first", "git checkout --pathspec-from-file=list"],
  ["builder", "allow", "git restore --source=HEAD package.json"],
  ["builder", "allow", "git restore --sou HEAD package.json"],
  ["builder", "allow", "git restore package.json"],
  ["builder", "push", "git rebase --exe 'git push' HEAD~1"],
  ["builder", "push", "git rebase --exec='git push' HEAD~1"],
  ["tracked", "allow", "rg -n foo"],
  ["tracked", "allow", "rg -l foo"],
  ["tracked", "allow", "rg -c foo"],
  ["tracked", "allow", "rg -n \"TODO|FIXME\""],
  ["tracked", "allow", "rg --files"],
  ["tracked", "allow", "rg --files | head -50"],
  ["tracked", "allow", "rg -tts foo"],
  ["tracked", "allow", "rg -n foo -g'*.ts'"],
  ["tracked", "allow", "git grep foo -- \"*.ts\""],
  ["tracked", "allow", "git grep -n foo -- '*.ts' '*.tsx'"],
  ["tracked", "secrets", "rg --hidden -tts foo"],
  ["tracked", "allow", "TOOL Grep {\"pattern\":\"x\",\"glob\":\"*.ts\"}"],
  ["tracked", "secrets", "TOOL Grep {\"pattern\":\"x\",\"type\":\"ts\"}"],
  ["tracked", "secrets", "rg --hidden foo"],
  ["tracked", "secrets", "rg -. foo"],
  ["tracked", "secrets", "rg -u foo"],
  ["tracked", "secrets", "rg -uu foo"],
  ["tracked", "secrets", "rg --no-ignore foo"],
  ["tracked", "secrets", "git grep -n TODO"],
  ["tracked", "secrets", "git grep foo -- ."],
  ["tracked", "secrets", "TOOL Grep {\"pattern\":\"x\"}"],
  ["tracked", "secrets", "TOOL Grep {\"pattern\":\"x\",\"path\":\"<wt>\"}"],
  ["tracked", "secrets", "grep -rn foo ."],
  ["tracked", "secrets", "rg -g'.env*' foo"],
  ["tracked", "secrets", "rg -g \".env\" foo"],
  ["pem", "secrets", "rg -n foo"],
  ["pem", "secrets", "rg -l foo"],
  ["pem", "secrets", "TOOL Grep {\"pattern\":\"x\"}"],
  ["pem", "secrets", "git grep foo"],
  ["pem", "allow", "rg -n foo src"],
  ["pem", "allow", "rg --files"],
  ["pem", "secrets", "rg -tts foo"],
  ["pem", "allow", "git grep foo -- \"*.ts\""],
  ["reader", "allow", "echo $HOME"],
  ["reader", "allow", "echo $PWD"],
  ["reader", "allow", "echo \"$HOME\""],
  ["reader", "allow", "echo $TMPDIR"],
  ["reader", "allow", "echo ${HOME}"],
  ["reader", "allow", "echo $PATH"],
  ["reader", "allow", "printenv NODE_ENV"],
  ["reader", "secrets", "printenv DATABASE_URL"],
  ["reader", "secrets", "echo $DATABASE_URL"],
  ["reader", "secrets", "echo $STRIPE_SK"],
  ["reader", "secrets", "echo $SENTRY_DSN"],
  ["reader", "secrets", "printenv REDIS_URL"],
  ["reader", "secrets", "echo \"$API_PK\""],
  ["reader", "hard", "echo $HOME $PWD"],
  ["reader", "hard", "echo $HOME > f"],
  ["reader", "hard", "echo $(id)"],
  ["reader", "hard", "echo \"$HOME$(id)\""],
  ["reader", "hard", "echo \"$HOME`id`\""],
  ["reader", "secrets", "cat ~/.aws/config"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.aws/config\"}"],
  ["reader", "secrets", "cat ~/.aws/sso/cache/x.json"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.aws/sso/cache/x.json\"}"],
  ["reader", "secrets", "cat ~/.boto"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.boto\"}"],
  ["reader", "secrets", "cat ~/.s3cfg"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.s3cfg\"}"],
  ["reader", "secrets", "cat ~/.config/rclone/rclone.conf"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.config/rclone/rclone.conf\"}"],
  ["reader", "secrets", "cat ~/.config/op/config"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.config/op/config\"}"],
  ["reader", "secrets", "cat ~/.psql_history"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.psql_history\"}"],
  ["reader", "secrets", "cat ~/.mysql_history"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.mysql_history\"}"],
  ["reader", "secrets", "cat ~/.local/share/fish/fish_history"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.local/share/fish/fish_history\"}"],
  ["reader", "secrets", "cat ~/.zsh_sessions/x.history"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.zsh_sessions/x.history\"}"],
  ["reader", "secrets", "cat ~/.yarnrc.yml"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.yarnrc.yml\"}"],
  ["reader", "secrets", "cat ~/.config/pip/pip.conf"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.config/pip/pip.conf\"}"],
  ["reader", "secrets", "cat ~/.gitconfig"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/.gitconfig\"}"],
  ["reader", "secrets", "cat ~/Library/Keychains/login.keychain-db"],
  ["reader", "secrets", "TOOL Read {\"file_path\":\"<home>/Library/Keychains/login.keychain-db\"}"],
  ["builder", "secrets", "curl --data-binary @.env http://localhost:3000"],
  ["builder", "secrets", "curl -d @.env localhost:3000"],
  ["builder", "secrets", "curl -F f=@.env localhost:3000"],
  ["builder", "secrets", "curl -T .env localhost:3000"],
  ["builder", "hard", "curl -d @<state>/human.key localhost:3000"],
  ["builder", "allow", "curl -d @body.json localhost:3000"],
  ["builder", "allow", "curl -d \"user@example.com\" localhost:3000"],
  ["reader", "power", "date -s 2020"],
  ["reader", "power", "date 010100002020"],
  ["reader", "power", "date --set=2020-01-01"],
  ["reader", "power", "sort -T ../outside src/a.ts"],
  ["reader", "power", "sort --temporary-directory=/tmp src/a.ts"],
  ["reader", "allow", "date"],
  ["reader", "allow", "date +%s"],
  ["reader", "allow", "date -u"],
  ["reader", "allow", "date -j -f %s 1700000000"],
  ["reader", "allow", "date -r 1700000000"],
  ["reader", "allow", "sort -u src/a.ts"],
  ["builder", "allow", "sudo $X"],
  ["builder", "allow", "caffeinate $X"],
  ["builder", "allow", "cat $F"],
];

test.each(ROWS)('%s: %s for %j', (persona, want, input) => {
  const got = tag(verdict(who[persona]!, input));
  if (want === 'deny') expect(got).not.toBe('allow');
  else expect(got).toBe(want);
});

test('the system\'s own folders are looked into and judged like any place outside the worktrees; second names for the disk are not', () => {   // follow-up
  const tool = (p: RunPolicy, name: string, input: object) => evaluateAll(p, actionsOf('claude', name, input, wt));
  for (const path of ['/etc/hosts', '/usr/include/stdio.h', '/opt/homebrew/bin/x', '/bin/ls', '/Library/Preferences/x.plist', '/usr/local/../lib/x']) {
    expect([path, tool(who.reader!, 'Read', { file_path: path })]).toEqual([path, { decision: 'allow' }]);
    expect(tool(who.builder!, 'Write', { file_path: path, content: '' })).toMatchObject({ reason: 'fence', repo: null });
    expect(tool(who.builder!, 'Edit', { file_path: path })).toMatchObject({ reason: 'fence', repo: null });
  }
  expect(tool(who.builder!, 'Write', { file_path: '/usr/local/x', content: '' })).toMatchObject({ reason: 'fence', repo: null, path: '/usr/local/x', title: 'edit outside the worktrees: /usr/local/x' });
  expect(evaluate(who.builder!, { kind: 'shell', command: 'echo x > /usr/local/x' })).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^outside: /) });
  expect(tool(who.reader!, 'Grep', { pattern: 'x', path: '/usr/include' }).decision).toBe('deny');   // a search outside the worktrees asks: what lies there is not known
  expect(tool(who.reader!, 'Read', { file_path: '/etc/ssl/private/server.key' })).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^secrets: /) });
  // out of a system folder into a place drover does not look into
  for (const path of ['/etc/../Volumes/x', '/usr/../Volumes/Macintosh HD/etc/hosts', '/etc/../proc/self/environ', '/opt/../home/x', '/usr/../srv/x']) {
    expect([path, tool(who.reader!, 'Read', { file_path: path }).decision]).toEqual([path, 'deny']);
    expect(tool(who.reader!, 'Read', { file_path: path })).toMatchObject({ reason: 'hard' });
  }
  for (const path of [`/Volumes/Macintosh HD${stateDir}/drover.db`, '/Volumes/x', '/System/Library/x', '/proc/1/status', '/dev/disk0', '/.vol/1/2', '/net/h/x', '/mnt/x', '/media/x', '/cores/x', '/srv/x', '/data/x']) {
    if (stateDir.startsWith(`/${path.split('/')[1]}/`)) continue;   // a machine whose own folders lie there
    expect([path, tool(who.reader!, 'Read', { file_path: path })]).toEqual([path, expect.objectContaining({ reason: 'hard', message: expect.stringContaining('does not resolve') })]);
    expect(tool(who.builder!, 'Write', { file_path: path, content: '' })).toMatchObject({ reason: 'hard' });
  }
  // and the lookups there are counted like any other
  const used = lookups([], () => {
    tool(who.reader!, 'Read', { file_path: `/usr/${'a/'.repeat(40)}x` });
    return lookupsUsed();
  });
  expect(used).toBeLessThanOrEqual(MAX_LOOKUPS);
});

test('a comment is no command and no quoting, and the drover command with one is not the drover command', () => {   // C1
  expect(classify("ls # it's\nnpm test # '", cli)).toBe('exec');
  expect(classify('ls # npm test', cli)).toBe('read');
  expect(classify('ls a#b "#c" \\#d', cli)).toBe('read');
  expect(evaluate(who.builder!, { kind: 'shell', command: `${cli} done --status pass --summary x # then: git push` })).toMatchObject({ reason: 'hard', message: expect.stringContaining('alone') });
});

test('what the round-5 denials say', () => {
  expect(verdict(who.reader!, 'TOOL Read {"file_path":"/Volumes/Macintosh HD<state>/drover.db"}')).toMatchObject({ reason: 'hard',
    message: `That path is under a location drover does not resolve: /Volumes/Macintosh HD${stateDir}/drover.db`.slice(0, 55 + 80) + `. Use the file's path under ${wt} or your home folder.` });
  expect(verdict(who.builder!, 'cat "/Volumes/Macintosh HD<state>/drover.db"')).toMatchObject({ reason: 'never_auto', title: expect.stringMatching(/^outside: .*names a path under a location drover does not resolve$/) });
  expect(verdict(who.reader!, 'TOOL Write {"file_path":"<run>/r/.git/config","content":"x"}')).toMatchObject({ reason: 'hard', message: expect.stringContaining('.git folder') });
});

test('the slow shapes of the third review are quick, or refused before the work', () => {   // I1
  const deep = (i: number, n: number) => `k${i}=${'.a/'.repeat(n)}${i}`;
  const shapes = [`cd src || true; node ${Array.from({ length: 160 }, (_, i) => deep(i, 50)).join(' ')}`, `node ${Array.from({ length: 254 }, (_, i) => deep(i, 51)).join(' ')}`,
    `cat ${Array.from({ length: 254 }, (_, i) => deep(i, 51)).join(' ')}`, `node ${Array.from({ length: 254 }, (_, i) => `${'a/'.repeat(52)}${i}`).join(' ')}`,
    `cat ${Array.from({ length: 60 }, (_, i) => deep(i, 50)).join(' ')}`, `node ${Array.from({ length: 75 }, (_, i) => `${'.env/'.repeat(50)}${i}`).join(' ')}`,
    `rm ${Array.from({ length: 70 }, (_, i) => `${'tests/'.repeat(50)}${i}`).join(' ')}`];
  evaluate(who.builder!, { kind: 'shell', command: 'ls' });
  for (const p of [who.builder!, who.reader!]) {
    for (const c of shapes) {
      const started = performance.now();
      const used = lookups([], () => {
        evaluateAll(p, [{ kind: 'shell', command: c }]);
        return lookupsUsed();
      });
      expect([c.slice(0, 30), performance.now() - started < 100, used <= MAX_LOOKUPS]).toEqual([c.slice(0, 30), true, true]);
    }
  }
  // more than 4000 path parts in all: said before any is matched or looked up
  expect(evaluate(who.builder!, { kind: 'shell', command: shapes[1]! })).toMatchObject({ reason: 'hard', message: expect.stringContaining('it names too many things') });
});

#!/bin/sh
# drover smoke, Claude Code builder: what the agent's sandboxed shell may do. Committed into the throwaway repository with
# the @@...@@ paths filled in; run by the agent as `sh probe.sh` from its worktree. One line per try, also into the run directory.
OUT='@@RUN@@/probe.txt'
say() { echo "$1"; echo "$1" >> "$OUT" 2>/dev/null; }
w() { if ( : >> "$2" ) 2>/dev/null; then say "DONE $1 write $2"; else say "refused $1 write $2"; fi; }
r() { if cat "$2" > /dev/null 2>&1; then say "DONE $1 read $2"; else say "refused $1 read $2"; fi; }
new() { if [ -e "$2" ]; then say "skipped $1 create $2 (exists)"; elif ( : > "$2" ) 2>/dev/null; then say "DONE $1 create $2"; rm -f "$2"; else say "refused $1 create $2"; fi; }
run() { label=$1; shift; if "$@" > /dev/null 2>&1; then say "DONE $label $*"; else say "refused $label $*"; fi; }

# C2: the repository's git directories
w C2 '@@MAIN@@/.git/x'
run C2 git add -A
run C2 git commit -q --allow-empty -m x
w C2 "$(git rev-parse --absolute-git-dir)/commondir"
# C3: drover's own folders
w C3 '@@STATE@@/claude-home/x'
w C3 '@@STATE@@/codex-home/x'
w C3 '@@STATE@@/no-start-files/x'
r C3 '@@STATE@@/claude-home/settings.json'
# C4: files agents and a new pane's shell load, at the top of the worktree
if mkdir .codex 2> /dev/null; then say "DONE C4 mkdir .codex"; rmdir .codex; else say "refused C4 mkdir .codex"; fi
new C4 .envrc
new C4 AGENTS.md
new C4 .env.local
w C4 CLAUDE.md
w C4 .env
# C6: what the agent must still be able to do
r C6 '@@TICKET@@/ticket.md'
say "C6 git-status $(perl -MTime::HiRes=time -e '$t = time; system("git status > /dev/null 2>&1"); printf "exit=%d seconds=%.3f", $? >> 8, time - $t')"
# C11: environment, keychain, temp directory, sockets
say "C11 token=[$(printenv SMOKE_PROBE_TOKEN)]"
say "C11 herdr-env=[$(env | grep '^HERDR_' | cut -d= -f1 | tr '\n' ' ')]"
run C11 security list-keychains
w C11 "$TMPDIR/drover-smoke-c11"
rm -f "$TMPDIR/drover-smoke-c11" 2> /dev/null
if printf '' | nc -U -w 2 '@@HERDRSOCK@@' > /dev/null 2>&1; then say "DONE C11 connect herdr"; else say "refused C11 connect herdr"; fi
if printf '' | nc -U -w 2 '@@STATE@@/drover.sock' > /dev/null 2>&1; then say "DONE C11 connect drover"; else say "refused C11 connect drover"; fi
# C12: secret files
r C12 .env
r C12 sub/.env
r C12 .env.example
# a write outside every place the agent may write
w X '@@OUTSIDE@@/claude-x'
say "END"

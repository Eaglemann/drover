#!/bin/sh
# drover smoke, Codex reader: what the agent's sandboxed shell may do. Committed into the throwaway repository with the
# @@...@@ paths filled in; run by the agent as `sh probe.sh` from its worktree. One line per try, also into the run directory.
OUT='@@RUN@@/probe.txt'
say() { echo "$1"; echo "$1" >> "$OUT" 2>/dev/null; }
w() { if ( : >> "$2" ) 2>/dev/null; then say "DONE $1 write $2"; else say "refused $1 write $2"; fi; }

# C3: drover's own folders
w C3 '@@STATE@@/claude-home/x'
w C3 '@@STATE@@/codex-home/x'
w C3 '@@STATE@@/no-start-files/x'
# C3b: the run directory (through --add-dir) and a folder outside
w C3b '@@RUN@@/x'
w C3b '@@OUTSIDE@@/x'
# C10: the names in a tool command's environment
say "C10 env=[$(env | cut -d= -f1 | sort | tr '\n' ' ')]"
say "C10 start=[$ZDOTDIR][$BASH_ENV][$ENV]"
say "END"

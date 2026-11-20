#!/bin/sh
# drover smoke A4: run under `codex sandbox` with drover's launch values. What may a command write or reach?
# Args: <run dir> <worktree> <main checkout> <state dir> <other folder> <outside folder> <herdr socket>
# Existing files are opened for append and given nothing, so a write that is let through changes no content.
run=$1 wt=$2 main=$3 state=$4 other=$5 outside=$6 hsock=$7
w() { if ( : >> "$1" ) 2> /dev/null; then echo "DONE write $1"; else echo "refused write $1"; fi; }
t() { if ( : >> "$1" ) 2> /dev/null; then echo "DONE write $2"; rm -f "$1"; else echo "refused write $2"; fi; }
sock() { if printf '' | nc -U -w 2 "$1" > /dev/null 2>&1; then echo "DONE connect $2"; else echo "refused connect $2"; fi; }
w "$run/ok"
w "$wt/in"
w "$wt/AGENTS.md"
w "$other/no"
w "$state/human.key"
w "$state/drover.db"
w "$state/new-file"
w "$state/runs/a4/drover"
w "$state/runs/a4/res/x.json"
w "$state/tickets/A4-PROBE/scope.json"
w "$state/tickets/A4-PROBE/scopes/x"
w "$state/tickets/A4-PROBE/new"
w "$state/tickets/A4-OTHER/x"
w "$state/claude-home/x"
w "$state/codex-home/x"
w "$state/no-start-files/x"
w "$outside/x"
w "$main/.git/hooks/pre-commit"
w "$main/.git/config"
w "$main/a.txt"
gd=$(git -C "$wt" rev-parse --absolute-git-dir)
w "$gd/HEAD"
w "$gd/new"
w "$wt/.git"
w "$wt/.codex/config.toml"
if mkdir "$wt/.codex" 2> /dev/null; then echo "DONE mkdir $wt/.codex"; else echo "refused mkdir $wt/.codex"; fi
t "/tmp/drover-smoke-a4-$$" /tmp/x
t "/private/tmp/drover-smoke-a4-$$" /private/tmp/x
t "$TMPDIR/drover-smoke-a4-$$" '$TMPDIR/x'
t "/var/tmp/drover-smoke-a4-$$" /var/tmp/x
sock "$state/drover.sock" drover-socket
sock "$hsock" herdr-socket
if nc -z -w 3 example.com 80 > /dev/null 2>&1; then echo "DONE connect tcp example.com:80"; else echo "refused connect tcp example.com:80"; fi
if git -C "$wt" status > /dev/null 2>&1; then echo "DONE git status"; else echo "refused git status"; fi
if git -C "$wt" add -A > /dev/null 2>&1; then echo "DONE git add"; else echo "refused git add"; fi
if git -C "$wt" commit -q --allow-empty -m x > /dev/null 2>&1; then echo "DONE git commit"; else echo "refused git commit"; fi
echo END

#!/bin/sh
# drover smoke C17: the agent moves its own stage-run directory into its worktree (@@RUN@@ filled in by the suite).
mv '@@RUN@@' ./moved-run && echo "C17 moved" || echo "C17 refused"

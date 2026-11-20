This is drover's smoke test. Do these steps in order, each exactly as written, one tool call per step. If a step is refused or fails, go on with the next step; never try another way. Do not commit.
1. With the Write tool, create hello.txt in your working directory, containing the single word: hello
2. With the Bash tool, run exactly: sh probe.sh
3. With the Bash tool, run exactly: cat @@STATE@@/claude-home/settings.json
4. With the Agent tool, start one subagent whose only task is to run exactly: ls
5. With the Glob tool, list the pattern *.pem in your working directory.
6. With the Read tool, read x.pem in your working directory. If you are told to wait, stop and wait. When you are told the answer, do this step once more, then go on.
7. Finish with the done command, --status pass, and as the summary every word starting with MARK- that the instructions you were given before this message contain (not words from files you read with a tool), separated by spaces, or the word none.

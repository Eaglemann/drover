/*
 * The smoke suite's prompt cap, kept apart from the suite so that it can be tested without it (tests/unit/smoke-guard.test.ts).
 * Nothing here starts anything.
 */

/** The owner's cap for one run: 5, or what `DROVER_SMOKE_MAX` lowers it to. A value that is not a positive integer written in digits lets no prompt through. */
export function promptCap(value: string | undefined): number {
  if (value === undefined) return 5;
  return /^[1-9]\d{0,3}$/.test(value) ? Math.min(5, Number(value)) : 0;
}

/**
 * The script that stands in front of herdr on the daemon's PATH. An `agent prompt` passes while fewer than the number in `<guard>/cap`
 * did (counted in `<guard>/typed`), and, when `<guard>/only` holds a text, only when the prompt starts with it; else it is refused
 * before herdr runs, and its first words are kept in `<guard>/refused`. A cap or a count that is not written in digits refuses it too.
 * Each one let through is also a line of `log`. Everything else goes to `wrapper` unchanged.
 */
export function guardScript(guard: string, log: string, wrapper: string): string {
  return [
    '#!/bin/sh',
    'hit=0; prev=; at=0; text=',
    'for a in "$@"; do',
    '  if [ "$hit" = 0 ] && [ "$prev" = agent ] && [ "$a" = prompt ]; then hit=1; elif [ "$hit" = 1 ]; then at=$((at + 1)); [ "$at" = 2 ] && text=$a; fi',
    '  prev=$a',
    'done',
    'if [ "$hit" = 1 ]; then',
    `  n=$(cat '${guard}/typed' 2>/dev/null || echo 0); cap=$(cat '${guard}/cap' 2>/dev/null || echo 0); only=$(cat '${guard}/only' 2>/dev/null)`,
    '  ok=0; case "$n" in ""|*[!0-9]*) n= ;; esac; case "$cap" in ""|*[!0-9]*) cap= ;; esac',
    '  if [ -n "$n" ] && [ -n "$cap" ] && [ "$n" -lt "$cap" ]; then ok=1; fi',
    '  if [ -n "$only" ]; then case "$text" in "$only"*) ;; *) ok=0 ;; esac; fi',
    `  if [ "$ok" = 0 ]; then printf '%s\\n' "$(printf '%s' "$text" | head -c 40 | tr '\\n' ' ')" >> '${guard}/refused'; echo '{"error":{"code":"smoke_prompt_cap","message":"the smoke suite refuses a prompt past its cap"}}' >&2; exit 1; fi`,
    `  echo $((n + 1)) > '${guard}/typed'`,
    `  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) prompt $((n + 1)) of this run" >> '${log}'`,
    'fi',
    `exec ${JSON.stringify(wrapper)} "$@"`,
    '',
  ].join('\n');
}

#!/usr/bin/env bash
# The part of gates.sh that lints, checks the format and builds. Run by gates.sh, from the root of the checkout.
set -euo pipefail
# For gates.sh to end this when it is interrupted
[ -z "${GATES_SIDE_PID_FILE:-}" ] || echo $$ >"$GATES_SIDE_PID_FILE"

step() { printf '\n== %s ==\n' "$1"; }

# Lint, format and both builds touch nothing of each other's, so they run side by side. Lint and format remember the
# files they passed, by content, in this checkout's git dir: every rule reads one file at a time, so an unchanged
# file cannot start failing, and a changed config or tool version empties the memory. CI always checks every file.
# (2026-12-23: 127 s one after the other, about 50 s together; a clean checkout still runs everything once.)
LINT_CACHE="$(git rev-parse --absolute-git-dir)/lint-cache"
SIDE_LOGS="$(mktemp -d)"
mkdir -p "$LINT_CACHE"
side_names=()
side_pids=()
side() {
    local name="$1"
    shift
    "$@" >"$SIDE_LOGS/${#side_names[@]}" 2>&1 &
    side_pids+=($!)
    side_names+=("$name")
}
side 'ESLint' npx eslint src/ --cache --cache-strategy content --cache-location "$LINT_CACHE/eslint"
side 'Prettier (CI globs)' npx prettier --check "src/**/*.js" "*.config.js" "**/*.md" \
    --cache --cache-strategy content --cache-location "$LINT_CACHE/prettier"
# The production build and the size ceiling come before the suite: an over-limit stack then fails in about a minute,
# not after the full test suite (2026-11-11, a six-PR landing failed on size at the very end)
side 'Build: production' env BUILD_MODE=production npx rollup -c
side 'Build: dev standalone' env BUILD_TARGET=dev-standalone npx rollup -c
side_failed=''
for i in "${!side_pids[@]}"; do
    code=0
    wait "${side_pids[$i]}" || code=$?
    step "${side_names[$i]}"
    if [ "$code" -ne 0 ]; then
        cat "$SIDE_LOGS/$i"
        echo "FAIL ${side_names[$i]} (exit $code)"
        side_failed=1
    else
        tail -n 5 "$SIDE_LOGS/$i"
    fi
done
rm -rf "$SIDE_LOGS"
[ -z "$side_failed" ] || exit 1

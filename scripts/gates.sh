#!/usr/bin/env bash
# The full pre-push gate, so a push never learns something from CI that it
# could have learned here.
#
# Covers every step of .github/workflows/ci.yml: ESLint, Prettier with CI's
# own globs (not `prettier --check .`, which also flags files CI ignores), the
# production build with its bundle-sharing and load-order checks, the 2 MiB
# @require ceiling (warning past 98%), the dev build, the split-bundle smoke
# test, the production-vs-dev value parity check and the test suite, last so
# that a size failure comes first.
#
# The suite runs on GitHub, not here (maintainer, 2026-12-29: it slowed the game
# played on this PC). HEAD is pushed to a temporary branch, gate/<sha>, and only
# a successful run of exactly that commit passes (scripts/github-suite.sh).
# Without a result from GitHub, or on a tree with uncommitted changes, the whole
# suite runs here instead. `GATES_TESTS=local` runs it here from the start: the
# run before a release, which is also the only local one with the GitHub-only
# files (vitest.github-only.js) besides that fallback.
#
# Prettier is here because agent commits skip the pre-commit hook by design
# (--no-verify), so their files reach main unformatted and CI rejects the
# push. Run from anywhere: `bash scripts/gates.sh`.
set -euo pipefail
# Give way to a game on this machine (yield-to-game.sh)
if [ -f "$(dirname "$0")/yield-to-game.sh" ]; then . "$(dirname "$0")/yield-to-game.sh"; fi
cd "$(dirname "$0")/.."
# shellcheck source=scripts/gates-lib.sh
. scripts/gates-lib.sh
# shellcheck source=scripts/github-suite.sh
. scripts/github-suite.sh

case "${GATES_TESTS:=github}" in
    github | local) ;;
    *)
        echo "GATES_TESTS is github or local, not $GATES_TESTS" >&2
        exit 2
        ;;
esac
# What is tested, built and stamped is this one commit; the end of the run checks that HEAD is still there
GATED="$(git rev-parse HEAD)"

# While this runs, switching branches here would gate a mix of two branches and build the wrong dev
# file. The lock in this checkout's own git dir lets the session's guard refuse a switch (2026-11-11).
GATES_LOCK="$(git rev-parse --absolute-git-dir)/gates-running"
date +%s >"$GATES_LOCK"
on_exit() {
    trap '' INT TERM HUP
    github_suite_cleanup
    rm -f "$GATES_LOCK"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

step() { printf '\n== %s ==\n' "$1"; }

# An agent worktree under .claude/worktrees can hold an empty node_modules: npx and Node's module lookup walk up to
# the main checkout's, but a direct node_modules/.bin path does not (2026-11-18, the suite died with exit 127).
VITEST=node_modules/.bin/vitest
if [ ! -x "$VITEST" ]; then
    main_checkout=$(git worktree list --porcelain | sed -n '1s/^worktree //p')
    VITEST="$main_checkout/node_modules/.bin/vitest"
fi

# First, so that GitHub tests while the rest runs here
tests_on=local
if [ "$GATES_TESTS" = github ]; then
    step 'Tests: handing them to GitHub'
    if ! git diff --quiet HEAD || ! git diff --cached --quiet; then
        echo "The tracked tree has uncommitted changes, which GitHub cannot see: the suite runs here."
    elif github_suite_begin "$GATED"; then
        tests_on=github
    else
        echo "No run on GitHub: $GITHUB_SUITE_WHY. The suite runs here."
        github_suite_cleanup
    fi
fi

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

step 'Bundle sharing and load order'
node scripts/check-bundle-sharing.mjs
node scripts/check-bundle-load-order.mjs

step 'Bundle sizes (2097152-byte @require ceiling)'
limit=2097152
# Past 98% a bundle is one feature from blocking a landing: say so on every run, before it does
warn=$((limit * 98 / 100))
for file in dist/Toolasha.user.js dist/libraries/*.js; do
    size=$(wc -c <"$file")
    if [ "$size" -gt "$limit" ]; then
        echo "FAIL $file is over the limit ($size bytes)"
        exit 1
    fi
    if [ "$size" -gt "$warn" ]; then
        echo "WARN $file is at $((size * 100 / limit))% of the limit ($size bytes, $((limit - size)) left): move a module out before it blocks a landing"
    else
        echo "ok   $file ($size bytes)"
    fi
done

step 'Split-bundle smoke test (load order, namespaces, bridge identity, no stray singleton copies)'
node scripts/check-bundle-smoke.mjs --require-build

step 'Production-vs-dev value parity (golden values through the published namespaces of both builds)'
node scripts/check-bundle-parity.mjs --require-build

step '@require URLs (classic scripts, not ES modules)'
node scripts/check-require-urls.mjs

run_suite_here() {
    # Only the failures and the summary. A bare `tail` lost both once Vitest began
    # ending its output with an isolate hint: a failed run showed nothing to act on.
    # The filter's exit status is ignored and Vitest's own is kept, so a failure still stops the gates.
    local tests_log tests_status timed_out_files
    tests_log=$(mktemp)
    # scripts/share-machine.mjs: other test runs on this machine make way for this one
    export TOOLLENNIUM_GATES=1
    # Every file, those left to GitHub too: this run is all the proof the commit gets
    export GATES_TESTS=local
    # Nothing printed for GATES_SILENCE_LIMIT minutes (default 10): the run is killed and the gate fails, freeing the lock.
    export GATES_SILENCE_SECONDS=$((${GATES_SILENCE_LIMIT:-10} * 60))
    set +e
    gates_run_watched "$tests_log" "$VITEST" run
    tests_status=$?
    # Vitest itself can die before reporting under load on Windows: a segfault (exit 139, 2026-11-14) or a V8 native
    # crash ("Native stack trace", exit 3, 2026-11-28). That is no test result: run the suite once more rather than
    # fail the gates. A run that printed a summary, whatever its result, is reported as it is.
    if gates_crashed "$tests_status" "$tests_log"; then
        echo "Vitest crashed before reporting (exit $tests_status); running the suite once more"
        gates_run_watched "$tests_log" "$VITEST" run
        tests_status=$?
    fi
    # A test that only timed out under load passes on its own (2026-11-18, the talisman reroll solver at 5 s cost a whole
    # gates rerun). When every failure is a timeout, a test's or a hook's, run just those files once more; any other
    # failure stands.
    if [ "$tests_status" -ne 0 ] && gates_only_timeouts "$tests_log"; then
        timed_out_files=$(grep -E '^ *FAIL ' "$tests_log" | sed -E 's/^ *FAIL +(\|[^|]*\| +)?([^ >]+).*/\2/' | sort -u)
        echo "Only timeouts failed; running those files once more: $timed_out_files"
        # shellcheck disable=SC2086
        gates_run_watched "$tests_log" "$VITEST" run $timed_out_files
        tests_status=$?
    fi
    set -e
    grep -E '^ *(FAIL|×) |^ *(Test Files|Tests) ' "$tests_log" || true
    if [ "$tests_status" -ne 0 ]; then
        echo "Tests failed (exit $tests_status); full log: $tests_log"
        exit "$tests_status"
    fi
    rm -f "$tests_log"
}

step 'Tests'
if [ "$tests_on" = github ]; then
    code=0
    github_suite_wait || code=$?
    github_suite_cleanup
    case "$code" in
        0) ;;
        1)
            echo "Tests failed on GitHub"
            exit 1
            ;;
        *)
            echo "No result from GitHub: $GITHUB_SUITE_WHY. The suite runs here."
            tests_on=local
            ;;
    esac
fi
if [ "$tests_on" = local ]; then run_suite_here; fi

if [ "$(git rev-parse HEAD)" != "$GATED" ]; then
    echo "HEAD moved from ${GATED:0:9} while the gates ran, so they passed no commit that is here now. Run them again."
    exit 1
fi

printf '\nAll gates passed.\n'
gates_write_stamp

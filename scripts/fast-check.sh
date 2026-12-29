#!/usr/bin/env bash
# Prettier and ESLint on only the files HEAD changes since <base>, in seconds, before the full gates.
#
#   bash scripts/fast-check.sh [base=origin/main]
#
# Runs in the current checkout (it needs node_modules there). gate-branch.sh and land-stack.sh call it first,
# so an unformatted or lint-failing file stops the run before the suite and both builds. 2026-11-21: 20
# unformatted files on five agent port branches failed a full gates run that this catches in seconds.
set -u
# Give way to a game on this machine (yield-to-game.sh)
if [ -f "$(dirname "$0")/yield-to-game.sh" ]; then . "$(dirname "$0")/yield-to-game.sh"; fi

base="${1:-origin/main}"
mb="$(git merge-base "$base" HEAD)" || { echo "[fast-check] no merge base with $base" >&2; exit 2; }
# The Unreleased section reached 90 entries before 3.103.0. A warning only; entries under a
# `<!-- shipped in` marker have been released and are not counted.
if [ -f CHANGELOG.md ]; then
    unreleased="$(awk '/^## Unreleased/ { on = 1; next }
        on && (/^<!-- shipped in/ || /^## /) { exit }
        on && /^### / { n++ }
        END { print n + 0 }' CHANGELOG.md)"
    if [ "$unreleased" -gt 40 ]; then
        echo "[fast-check] warning: CHANGELOG.md has $unreleased unreleased entries (over 40);" \
            "fold new fixes into an existing entry" >&2
    fi
fi

# Many test lines, a second test file for a module, real waits: warnings only (test-warnings.mjs)
warnings="$(dirname "$0")/test-warnings.mjs"
[ ! -f "$warnings" ] || node "$warnings" diff "$mb" || true

bin="node_modules/.bin"
[ -x "$bin/prettier" ] || { echo "[fast-check] no node_modules here ($(pwd))" >&2; exit 2; }

mapfile -t files < <(git diff --name-only --diff-filter=d "$mb"..HEAD -- '*.js' '*.mjs' '*.cjs' '*.json' '*.md')
if [ "${#files[@]}" -eq 0 ]; then
    echo "[fast-check] no formattable files changed since $base"
    exit 0
fi
mapfile -t jsfiles < <(printf '%s\n' "${files[@]}" | grep -E '\.(js|mjs|cjs)$' || true)

code=0
"$bin/prettier" --no-color --check "${files[@]}" >/tmp/fast-check-prettier.$$ 2>&1 || {
    grep -E '\[warn\]' /tmp/fast-check-prettier.$$ | grep -v 'Code style issues' >&2
    echo "[fast-check] Prettier: run prettier --write on those files and commit" >&2
    code=1
}
rm -f /tmp/fast-check-prettier.$$
if [ "${#jsfiles[@]}" -gt 0 ]; then
    "$bin/eslint" --quiet "${jsfiles[@]}" >&2 || {
        echo "[fast-check] ESLint errors above" >&2
        code=1
    }
fi
# A changed test that vi.mock()s bundle-bridge must stub the accessors every mock of it carries; the guard
# test that says so only ran in the full gates (2026-11-21 and 2026-11-23, both caught there).
mapfile -t bridgeMocks < <(printf '%s\n' "${jsfiles[@]}" | grep -E '\.test\.js$' | while read -r f; do
    grep -lE "vi\.mock\([^)]*bundle-bridge" "$f" 2>/dev/null
done)
if [ "${#bridgeMocks[@]}" -gt 0 ]; then
    "$bin/vitest" run src/utils/bundle-bridge-mocks.test.js >/tmp/fast-check-bridge.$$ 2>&1 || {
        grep -E '^\s*\+\s+"|FAIL' /tmp/fast-check-bridge.$$ >&2
        echo "[fast-check] a bundle-bridge mock is missing a required stub (see bundle-bridge-mocks.test.js)" >&2
        code=1
    }
    rm -f /tmp/fast-check-bridge.$$
fi

# A setting help edit can break a test that pins a phrase of it in another module's suite. The AGENTS rule to
# run every `.help` test was skipped in a builder's fix round (2026-11-28, tooltip-prices pinned "time value").
if printf '%s\n' "${jsfiles[@]}" | grep -qx 'src/core/settings-schema.js'; then
    mapfile -t helpTests < <(grep -rlE '\.help' --include='*.test.js' src scripts 2>/dev/null)
    if [ "${#helpTests[@]}" -gt 0 ]; then
        "$bin/vitest" run "${helpTests[@]}" >/tmp/fast-check-help.$$ 2>&1 || {
            grep -E 'FAIL|Expected|Received' /tmp/fast-check-help.$$ | head -20 >&2
            echo "[fast-check] a test reading setting help text fails (settings-schema.js changed)" >&2
            code=1
        }
        rm -f /tmp/fast-check-help.$$
    fi
fi

# A changelog line added after the gates can push an entry past the format test's limits (600-character body);
# it failed CI on #1435 (2026-12-15) and was caught only by hand on #1439 the same day.
if printf '%s\n' "${files[@]}" | grep -qx 'CHANGELOG.md'; then
    "$bin/vitest" run scripts/changelog-format.test.js >/tmp/fast-check-changelog.$$ 2>&1 || {
        grep -E '^\+ |FAIL' /tmp/fast-check-changelog.$$ | head -10 >&2
        echo "[fast-check] CHANGELOG.md breaks the entry format (scripts/changelog-format.test.js)" >&2
        code=1
    }
    rm -f /tmp/fast-check-changelog.$$
fi

[ "$code" = 0 ] && echo "[fast-check] ${#files[@]} changed files pass Prettier and ESLint"
exit "$code"

#!/usr/bin/env bash
# Bring a branch up to date with main, run the quick checks on the result, push it and open its PR.
#
#   bash scripts/open-pr.sh <branch> --title "<Conventional Commit title>" --body-file <file>
#   bash scripts/open-pr.sh <branch> --update     (new commits for a PR that is open already: the same, but no new PR)
#
# --update is how a chat in its own worktree sends a review fix: it cannot push by hand (2026-12-29).
#
# The full gates are NOT run here: GitHub's checks run on the PR and land-stack.sh runs the full gates once, on what
# reaches main (maintainer, 2026-12-27). A branch never pushed is rebased onto main; one already on origin gets main
# merged in, so nothing is ever force-pushed. CHANGELOG.md is merged entry by entry (changelog-pr-entries.mjs
# --with-edits). Any other conflict stops the run with the branch as it was.
#
# Quick checks: fast-check.sh, a few tests (the changed ones, those named after a changed module and those that scan
# the source tree: scripts/pr-tests.mjs), the bundle precheck for a new shared module, and both a build and the bundle
# smoke test when the bundle wiring changed. The PR's CI runs every test. They run in ../Toolasha-integ under the same
# lock as the gates and landings.
set -euo pipefail
# Give way to a game on this machine (yield-to-game.sh)
if [ -f "$(dirname "$0")/yield-to-game.sh" ]; then . "$(dirname "$0")/yield-to-game.sh"; fi

fail() {
    echo "[open-pr] $*" >&2
    exit 1
}
usage() {
    echo 'usage: bash scripts/open-pr.sh <branch> --title "<Conventional Commit title>" --body-file <file>' >&2
    echo '       bash scripts/open-pr.sh <branch> --update' >&2
    exit 2
}

branch="" title="" body="" update=""
while [ $# -gt 0 ]; do
    case "$1" in
        --title) title="${2:-}"; shift ;;
        --body-file) body="${2:-}"; shift ;;
        --update) update=1 ;;
        -*) usage ;;
        *) [ -z "$branch" ] || usage; branch="$1" ;;
    esac
    shift || usage
done
[ -n "$branch" ] || usage
if [ -n "$update" ]; then [ -z "$title$body" ] || usage; else [ -n "$title" ] && [ -n "$body" ] || usage; fi
case "$branch" in main | releases | release-please--*) fail "$branch is not a branch to open a PR from" ;; esac
[ -n "$update" ] || [[ "$title" =~ ^(feat|fix|perf|refactor|docs|test|chore|build|ci|style|revert)(\([^\)]+\))?!?:\ [^A-Z] ]] ||
    fail "the title is not a Conventional Commit in lowercase: $title"
if [ -z "$update" ]; then
    [ -s "$body" ] || fail "no PR text in $body"
    body="$(cd "$(dirname "$body")" && pwd)/$(basename "$body")"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$(cd "$(git rev-parse --git-common-dir)" && pwd)")"
INTEG="$(dirname "$ROOT")/Toolasha-integ"
# shellcheck source=scripts/gates-lib.sh
. "$SCRIPT_DIR/gates-lib.sh"
cd "$ROOT"
REPO="$(origin_repo)" || fail "could not read owner/name from origin"
[ -d "$INTEG/node_modules" ] || fail "$INTEG is missing or has no node_modules"
old="$(git rev-parse -q --verify "refs/heads/$branch")" || fail "no local branch $branch"

# The worktree that has the branch checked out, if any: its files move with the branch, so it must be clean
holder="$(git worktree list --porcelain | awk -v b="branch refs/heads/$branch" '
    /^worktree / { wt = substr($0, 10) } $0 == b { print wt }')"
[ -z "$holder" ] || [ -z "$(git -C "$holder" status --porcelain --untracked-files=no)" ] ||
    fail "$holder has uncommitted changes; commit them first"

# A stacked PR (another base) would get main merged into it here, so --update takes only one into main
existing="$(gh pr list --repo "$REPO" --head "$branch" ${update:+--base main} --state open --json url --jq '.[].url')"
if [ -n "$update" ]; then
    [ -n "$existing" ] || fail "$branch has no open PR into main to update"
else
    [ -z "$existing" ] || fail "$branch already has an open PR: $existing (send new commits to it with --update)"
fi

integ_lock_acquire "open-pr $branch" || exit 2
cleanup() {
    git -C "$INTEG" rebase --abort >/dev/null 2>&1 || true
    git -C "$INTEG" merge --abort >/dev/null 2>&1 || true
    git -C "$INTEG" checkout -q -- . >/dev/null 2>&1 || true
    integ_lock_release
}
trap cleanup EXIT
[ -z "$(git -C "$INTEG" status --porcelain)" ] || fail "$INTEG has uncommitted changes; clean it first"

git fetch -q origin
remote="$(git ls-remote origin "refs/heads/$branch" | cut -f1)"
[ -z "$remote" ] || git merge-base --is-ancestor "$remote" "$old" 2>/dev/null ||
    fail "origin has commits on $branch that the local branch does not; pull them first"
git merge-base --is-ancestor "$old" origin/main && fail "$branch has nothing that main does not"
if [ -n "$update" ] && [ "$remote" = "$old" ]; then
    echo "[open-pr] $existing already has everything on $branch; nothing was pushed"
    exit 0
fi

cd "$INTEG"
git checkout -q --detach "$old"
git config --get merge.changelog.driver >/dev/null || node "$SCRIPT_DIR/setup-merge-driver.mjs"

# Every CHANGELOG.md the update produces is replaced by main's file plus the branch's own entries and edits
fix_changelog() {
    git diff --quiet "$(git merge-base origin/main "$old")" "$old" -- CHANGELOG.md && return 0
    node "$SCRIPT_DIR/changelog-pr-entries.mjs" --pr "$old" --base origin/main --with-edits --write >/dev/null || return 1
    node_modules/.bin/prettier --write CHANGELOG.md >/dev/null
}

if git merge-base --is-ancestor origin/main HEAD; then
    echo "[open-pr] $branch already holds main"
elif [ -z "$remote" ] && [ -z "$(git rev-list --merges "origin/main..$old")" ]; then
    echo "[open-pr] rebasing $branch onto main (it was never pushed)"
    if ! HUSKY=0 git -c core.editor=true rebase -q origin/main >/dev/null 2>&1; then
        files="$(git diff --name-only --diff-filter=U | tr '\n' ' ')"
        fail "$branch conflicts with main in: ${files:-<unknown>}. Nothing was changed; update it by hand and run this again"
    fi
    fix_changelog || fail "could not rebuild CHANGELOG.md; nothing was changed"
    if ! git diff --quiet; then
        git add CHANGELOG.md
        HUSKY=0 git commit -q --amend --no-edit --no-verify
    fi
else
    echo "[open-pr] merging main into $branch (it is already on origin)"
    git merge --no-ff --no-commit origin/main >/dev/null 2>&1 || true
    files="$(git diff --name-only --diff-filter=U | grep -vx 'CHANGELOG.md' | tr '\n' ' ' || true)"
    [ -z "$files" ] ||
        fail "$branch conflicts with main in: $files. Nothing was changed; update it by hand and run this again"
    git rev-parse -q --verify MERGE_HEAD >/dev/null || fail "merging main into $branch failed; nothing was changed"
    fix_changelog || fail "could not rebuild CHANGELOG.md; nothing was changed"
    git add CHANGELOG.md
    HUSKY=0 git commit -q --no-verify -m "Merge branch 'main' into $branch"
fi
new="$(git rev-parse HEAD)"

echo "[open-pr] quick checks on ${new:0:9}"
bash "$SCRIPT_DIR/fast-check.sh" origin/main || fail "quick checks failed; the branch was not changed or pushed"
changed="$(git diff --name-only --diff-filter=d origin/main...HEAD)"
added="$(git diff --name-only --diff-filter=A origin/main...HEAD)"
log="$(mktemp -d)/open-pr.log"
run() { # <what> <command...>
    local what="$1"
    shift
    local status=0
    gates_run_watched "$log" "$@" || status=$?
    # As in gates.sh: a run that died before it reported is no result, so it gets one more try
    if gates_crashed "$status" "$log"; then
        echo "[open-pr] $what crashed before reporting (exit $status); running it once more"
        status=0
        gates_run_watched "$log" "$@" || status=$?
    fi
    [ "$status" -ne 0 ] || return 0
    tail -n 40 "$log" >&2
    fail "$what failed; the branch was not changed or pushed (log: $log)"
}
picked="$(node "$SCRIPT_DIR/pr-tests.mjs" <<<"$changed")" || fail "could not pick the tests to run; nothing was pushed"
mapfile -t tests < <(grep . <<<"$picked" || true)
if [ "${#tests[@]}" -gt 0 ]; then
    echo "[open-pr] running ${#tests[@]} test files; the PR's CI runs them all"
    report="$(dirname "$log")/tests.json"
    run "a test of the change" node_modules/.bin/vitest run --passWithNoTests \
        --reporter=default --reporter=json --outputFile="$report" "${tests[@]}"
    grep -E '^ *(Test Files|Tests) ' "$log" || true
    # Slow tests are named, never refused
    [ ! -f "$report" ] || node "$SCRIPT_DIR/test-warnings.mjs" slow "$report" || true
fi
if grep -qE '^src/(utils|core)/.*\.js$' <<<"$(grep -v '\.test\.js$' <<<"$added" || true)"; then
    run "the bundle precheck" node_modules/.bin/vitest run scripts/bundle-sharing-precheck.test.js
fi
if grep -qE '^(rollup\.config.*\.js|library-headers/|userscript-header\.txt|src/libraries/)' <<<"$changed"; then
    echo "[open-pr] the bundle wiring changed: building and loading the bundles"
    run "the build" npm run build
    run "the bundle smoke test" npm run check:bundle-smoke
fi
gates_write_stamp quick

# Only now does the branch move, and only if nobody moved it meanwhile
[ "$(git rev-parse "refs/heads/$branch")" = "$old" ] || fail "$branch moved while this ran; run it again"
if [ "$new" != "$old" ]; then
    if [ -n "$holder" ]; then
        git -C "$holder" checkout -q -B "$branch" "$new" || fail "could not move $branch in $holder; nothing was pushed"
    else
        git update-ref "refs/heads/$branch" "$new" "$old"
    fi
fi
# Never forced: a refused push means the branch on origin moved
git push -q origin "$new:refs/heads/$branch"
git checkout -q --detach "$new"
if [ -n "$update" ]; then
    echo "[open-pr] $existing is now at ${new:0:9}"
    echo "[open-pr] next: answer its review threads (scripts/pr-thread-reply.sh), a new in-game check if the code changed, then land-stack.sh"
    exit 0
fi
url="$(gh pr create --repo "$REPO" --base main --head "$branch" --title "$title" --body-file "$body")"
echo "[open-pr] $url at ${new:0:9}"
echo "[open-pr] next: GitHub's checks, the in-game check (bash scripts/live-check.sh ${url##*/} \"...\"), then land-stack.sh"

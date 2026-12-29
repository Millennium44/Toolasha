#!/usr/bin/env bash
# Build one ref, or a ref plus branches merged onto it, into the dev build the maintainer's dev loader serves,
# without touching the main checkout's branch. Builds in its own worktree, ../Toolasha-devload, so it never
# collides with gates or land-stack.sh running in ../Toolasha-integ. Copies the result into this checkout's dist/.
# Then reload the game tab until window.Toolasha.buildStamp matches the stamp printed here.
#
#   bash scripts/dev-load-branch.sh feat/some-branch
#   bash scripts/dev-load-branch.sh origin/main
#   bash scripts/dev-load-branch.sh origin/main origin/feat/a origin/feat/b   # main plus open PRs
#   bash scripts/dev-load-branch.sh --replace origin/main                     # over another chat's build
#
# The build is claimed for the chat that loads it for 30 minutes (scripts/claim.mjs, `dist`), and another chat's run
# stops while that claim runs: on 2026-12-28 one chat replaced a build another was testing. Ask that chat, or wait;
# --replace is for when it has said yes. `node scripts/claim.mjs free dist` gives the build up early.
#
# The first ref is the base, checked out detached; each further ref is merged onto it in order (CHANGELOG.md
# through the changelog merge driver when it is registered). A merge that conflicts stops the script and
# leaves the worktree as it was, and dist/ untouched.
#
# The build is minified: Tampermonkey starts the 35 MB readable build so late that the game's socket is already open
# (6 of 6 loads, and some then miss the login data), while the 11 MB one started in time on 6 of 6 (2026-12-24).
# READABLE=1 builds the readable one, for stepping through code.
set -euo pipefail
# Give way to a game on this machine (yield-to-game.sh)
if [ -f "$(dirname "$0")/yield-to-game.sh" ]; then . "$(dirname "$0")/yield-to-game.sh"; fi

replace=''
[ "${1:-}" != --replace ] || { replace=--force; shift; }
[ $# -ge 1 ] || { echo "usage: dev-load-branch.sh [--replace] <base-ref> [<ref-to-merge> ...]" >&2; exit 1; }
here="$(cd "$(dirname "$0")/.." && pwd)"
work="$here/../Toolasha-devload"

# The moment a build was made, read from its @version: it matches buildStamp and survives minifying
stamp_of() {
    sed -nE '1,30s/^\/\/ @version .*\.([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})[[:space:]]*$/\1-\2-\3T\4:\5:\6Z/p' "$1" 2>/dev/null || true
}

claim() { (cd "$here" && node scripts/claim.mjs "$@"); }
refuse() {
    echo "The dev build could not be claimed; nothing was replaced. Ask the chat named above or wait, or pass --replace once it agrees." >&2
    exit 1
}
# Run by hand there is no chat to claim for, and nothing is refused
chat="${CLAUDE_CODE_SESSION_ID:-}"
[ -z "$chat" ] || [ -n "$replace" ] || claim check dist >&2 || refuse

manifest="$here/dist/dev-build-manifest.json"
old="$(stamp_of "$here/dist/Toolasha-dev.user.js")"
if [ -n "$old" ] && grep -qF "\"stamp\": \"$old\"" "$manifest" 2>/dev/null; then
    echo "Replacing the dev build of $old: $(sed -nE 's/.*"(base|ref)": "([^"]*)".*/\2/p' "$manifest" | paste -sd' ' -)"
elif [ -n "$old" ]; then
    echo "Replacing a dev build of $old that this script did not make"
fi

if [ ! -d "$work" ]; then
    echo "Creating ../Toolasha-devload (first run; npm ci follows)."
    git -C "$here" worktree add -q --detach "$work" origin/main
fi
lock="$(git -C "$work" rev-parse --git-dir)/devload-running"
[ -e "$lock" ] && { echo "dev-load-branch.sh is already running in ../Toolasha-devload." >&2; exit 1; }
touch "$lock"
trap 'rm -f "$lock"' EXIT

[ -d "$work/node_modules" ] || (cd "$work" && npm ci --no-audit --no-fund)
# The changelog merge driver lives in the shared git config; register it if this clone lacks it
git -C "$work" config --get merge.changelog.driver >/dev/null || (cd "$work" && node scripts/setup-merge-driver.mjs)

git -C "$work" fetch -q origin
git -C "$work" reset -q --hard
git -C "$work" checkout -q --detach "$1"
base_ref="$1"
base_sha="$(git -C "$work" rev-parse --short HEAD)"
shift
# Each branch's commit is read as it is merged: a commit made while the build runs is not in it (2026-12-28)
merged=()
for ref in "$@"; do
    merged+=("$(git -C "$work" rev-parse --short "$ref")")
    if ! git -C "$work" -c user.name=devload -c user.email=devload@localhost merge -q --no-edit --no-ff "$ref"; then
        git -C "$work" merge --abort || true
        echo "Merging $ref conflicts; nothing was built. Resolve it on the branch or leave it out." >&2
        exit 1
    fi
done

if [ "${READABLE:-}" = 1 ]; then minify=''; else minify=1; fi
(cd "$work" && MINIFY="$minify" npm run -s build:dev)
# Asked again here: another chat may have claimed the build while this one was being made
[ -z "$chat" ] || claim take dist "test build of $base_ref${*:+ + $*}" $replace || refuse
cp "$work/dist/Toolasha-dev.user.js" "$here/dist/Toolasha-dev.user.js"

# Record what this build holds. /pickup compares the stamp here with dist's own: when they differ, something else
# (gates.sh, build:dev, land-stack) rebuilt dist since, and the list of merged branches no longer holds.
stamp="$(stamp_of "$here/dist/Toolasha-dev.user.js")"
{
    printf '{\n  "stamp": "%s",\n  "base": "%s",\n  "baseSha": "%s",\n  "merged": [' "$stamp" "$base_ref" "$base_sha"
    sep=''
    i=0
    for ref in "$@"; do
        printf '%s\n    {"ref": "%s", "sha": "%s"}' "$sep" "$ref" "${merged[$i]}"
        sep=','
        i=$((i + 1))
    done
    printf '\n  ]\n}\n'
} > "$manifest"

echo "Dev build from: $(git -C "$work" log --oneline -1)"
[ $# -gt 0 ] && echo "Merged: $*"
echo "buildStamp = '$stamp'"
echo "Reload the game tab until window.Toolasha.buildStamp matches (usually the second load)."

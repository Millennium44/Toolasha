#!/usr/bin/env bash
# Wrap a commit message's body at 90 characters, check the whole message with commitlint, then commit with it.
#
#   bash scripts/commit-msg.sh <message-file> [git commit options, e.g. --no-verify]
#
# Commits in the current directory's checkout; the message file itself is not changed. commitlint comes from the
# main checkout, so this works in a .claude/worktrees checkout with no node_modules. A refused message or a
# failed commit exits nonzero and says nothing was committed.
set -uo pipefail

[ $# -ge 1 ] || { echo "usage: commit-msg.sh <message-file> [git commit options]" >&2; exit 2; }
msg="$1"
shift
[ -f "$msg" ] || { echo "[commit-msg] no message file: $msg" >&2; exit 2; }

here="$(cd "$(dirname "$0")" && pwd)"
common="$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)" || exit 2
main="$(dirname "$common")"
commitlint="$main/node_modules/.bin/commitlint"
[ -x "$commitlint" ] || { echo "[commit-msg] no commitlint in $main/node_modules; nothing was committed" >&2; exit 2; }

wrapped="$(mktemp)"
trap 'rm -f "$wrapped"' EXIT
node "$here/commit-msg-wrap.mjs" "$msg" >"$wrapped" || { echo "[commit-msg] nothing was committed" >&2; exit 1; }

"$commitlint" --cwd "$main" --verbose <"$wrapped"
code=$?
if [ "$code" -ne 0 ]; then
    echo "[commit-msg] NOT COMMITTED: commitlint refused $msg (exit $code)" >&2
    exit "$code"
fi

before="$(git rev-parse -q --verify HEAD || true)"
git commit "$@" -F "$wrapped"
code=$?
if [ "$code" -ne 0 ]; then
    echo "[commit-msg] NOT COMMITTED: git commit failed (exit $code)" >&2
    exit "$code"
fi
after="$(git rev-parse -q --verify HEAD || true)"
if [ "$after" = "$before" ]; then
    echo "[commit-msg] HEAD did not move; no new commit"
else
    echo "[commit-msg] committed $after"
fi

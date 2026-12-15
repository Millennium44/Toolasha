#!/usr/bin/env bash
# Run the full gates on one branch (or any ref) in the integration worktree, ../Toolasha-integ,
# so the main checkout and its dev build stay untouched.
#
#   bash scripts/gate-branch.sh <ref> [log-file]
#
# Fetches, checks the ref out detached in ../Toolasha-integ, runs scripts/gates.sh there with
# ALLOW_INTEGRATION=1 and exits with gates' own exit code. Piping gates into `tail` hid a failure
# once (2026-11-19: "exit 0" on a failed bundle-sharing check), so the code is kept and printed.
set -u

ref="${1:-}"
if [ -z "$ref" ]; then
    echo "usage: bash scripts/gate-branch.sh <ref> [log-file]" >&2
    exit 2
fi

repo_root="$(git rev-parse --show-toplevel)"
integ="$(dirname "$repo_root")/Toolasha-integ"
log="${2:-${TMPDIR:-/tmp}/gate-branch-$(echo "$ref" | tr '/' '-').log}"

if [ ! -d "$integ" ]; then
    echo "[gate-branch] $integ does not exist; create it with: git worktree add --detach ../Toolasha-integ origin/main" >&2
    exit 2
fi

# One job at a time in the integration worktree (land-stack.sh takes the same lock).
# shellcheck source=scripts/gates-lib.sh
. "$repo_root/scripts/gates-lib.sh"
integ_lock_acquire "gate-branch $ref" || exit 2
trap integ_lock_release EXIT

cd "$integ" || exit 2
git fetch -q origin || exit 2
# A branch that exists only on origin (pushed by sha from an agent worktree) has no local ref here, and
# `git checkout --detach <name>` then fails ("--detach cannot be used with -b"). Resolve it to a commit first.
if sha="$(git rev-parse -q --verify "$ref^{commit}" 2>/dev/null)"; then
    :
elif sha="$(git rev-parse -q --verify "origin/$ref^{commit}" 2>/dev/null)"; then
    echo "[gate-branch] $ref has no local ref; using origin/$ref"
else
    echo "[gate-branch] $ref is neither a local ref nor origin/$ref" >&2
    exit 2
fi
if ! git checkout -q --detach "$sha"; then
    echo "[gate-branch] could not check out $ref in $integ" >&2
    exit 2
fi
echo "[gate-branch] gating $(git log --oneline -1) in $integ; log: $log"

# An agent worktree whose HEAD is detached at a commit the gated ref does not contain may hold work the branch is
# missing: on 2026-12-04 a review fix amended onto a detached HEAD was never on the branch that was gated and
# pushed. Warn, do not stop; the gates still run on what was asked.
git worktree list --porcelain | awk '
    /^worktree / { wt = substr($0, 10); head = ""; next }
    /^HEAD / { head = $2; next }
    /^detached/ { if (wt ~ /\.claude[\\\/]worktrees[\\\/]/) print wt " " head }
' | while read -r wt head; do
    if ! git merge-base --is-ancestor "$head" "$sha" 2>/dev/null; then
        echo "[gate-branch] WARNING: $wt is detached at $(git log --oneline -1 "$head"), which $ref does not contain." >&2
        echo "[gate-branch]          If that worktree belongs to $ref, re-attach it (git -C <wt> checkout -B <branch> HEAD) and gate again." >&2
    fi
done

# Seconds-long Prettier + ESLint on the changed files first (the main checkout's copy, so an older branch without
# the script still gets it): a formatting slip stops here instead of after the suite and both builds.
if ! bash "$repo_root/scripts/fast-check.sh" origin/main; then
    echo "[gate-branch] gates exit code: 1 (fast check failed; full gates not run)"
    echo "GATES FAILED $ref (fast check)"
    exit 1
fi

ALLOW_INTEGRATION=1 bash scripts/gates.sh >"$log" 2>&1
code=$?
tail -n 3 "$log"
# The pass stamp guard-bash looks for. Written here as well as by gates.sh because the gates.sh that just ran is the
# branch's own copy, and a branch cut before the stamp existed has none. Needs the exit code AND the line, and a clean tree.
if [ "$code" -eq 0 ] && grep -q '^All gates passed\.' "$log"; then
    gates_write_stamp
fi
echo "[gate-branch] gates exit code: $code"
# One unmistakable last line: a wrapper that echoes its own exit code (`gate-branch.sh x; echo $?`) once read
# as a pass while the gates had failed (2026-12-15). Read this line, never the wrapper.
if [ "$code" -eq 0 ]; then echo "GATES PASSED $ref $sha"; else echo "GATES FAILED $ref $sha"; fi
exit "$code"

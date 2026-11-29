#!/usr/bin/env bash
# Helpers sourced by scripts/gates.sh and scripts/gate-branch.sh (and tested by gates-lib.test.js).

# gates_crashed <exit-status> <log-file>
# True when a test run died instead of finishing: non-zero exit, no Vitest summary line, and a crash signature
# (exit 139, a V8 native crash, a dead worker). A run that printed a summary keeps its real result.
gates_crashed() {
    local status="$1" log="$2"
    [ "$status" -ne 0 ] || return 1
    if grep -qE '^ *(Test Files|Tests) ' "$log"; then return 1; fi
    [ "$status" -eq 139 ] && return 0
    grep -qE 'Native stack trace|FATAL ERROR|Worker exited unexpectedly|Fatal error in|Check failed|#FailureMessage Object' "$log"
}

# gates_write_stamp
# Records that the gates passed on this checkout's HEAD: a file named after the sha in the git common dir's
# gates-passed/ (shared by every worktree), so guard-bash can refuse a PR or a push to main on a head that never
# passed. Only a clean tracked tree is stamped; stamps older than 14 days are pruned.
gates_write_stamp() {
    local sha common dir
    if ! git diff --quiet HEAD || ! git diff --cached --quiet; then
        echo "Tracked tree is dirty: no pass stamp written."
        return 0
    fi
    sha="$(git rev-parse HEAD)" || return 0
    common="$(git rev-parse --git-common-dir)" || return 0
    dir="$common/gates-passed"
    mkdir -p "$dir" || return 0
    date -u +%Y-%m-%dT%H:%M:%SZ >"$dir/$sha"
    find "$dir" -type f -mtime +14 -delete 2>/dev/null || true
    echo "Pass stamp written for $sha."
}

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

# integ_lock_acquire <who> [wait-seconds]
# One job at a time in ../Toolasha-integ: land-stack.sh and gate-branch.sh both check out, merge and build there,
# and two at once gate a mix of two branches (2026-12-09: a landing and a branch gate collided). The lock is a
# directory in the git common dir (mkdir is atomic) holding "<pid> <epoch> <who>". A second job waits, printing
# the holder, up to the wait (INTEG_LOCK_WAIT, default 1800 s), then fails. A holder whose process is gone, or
# older than 4 hours, is stale and taken over. Returns 0 on acquire, 1 on timeout.
integ_lock_acquire() {
    local who="$1" wait="${2:-${INTEG_LOCK_WAIT:-1800}}" common dir holder pid started waited=0 said=''
    common="$(cd "$(git rev-parse --git-common-dir)" && pwd)" || return 1
    dir="$common/integ-lock"
    INTEG_LOCK_DIR="$dir"
    while ! mkdir "$dir" 2>/dev/null; do
        holder="$(cat "$dir/holder" 2>/dev/null)"
        pid="${holder%% *}"
        started="$(echo "$holder" | cut -d' ' -f2)"
        if [ -n "$holder" ] && { ! kill -0 "$pid" 2>/dev/null || [ $(($(date +%s) - started)) -gt 14400 ]; }; then
            echo "[integ-lock] taking over a stale lock ($holder)" >&2
            # Only if it is still the holder judged stale, so a lock someone else just took is left alone.
            [ "$(cat "$dir/holder" 2>/dev/null)" = "$holder" ] && rm -rf "$dir"
            continue
        fi
        if [ "$waited" -ge "$wait" ]; then
            echo "[integ-lock] ../Toolasha-integ is still in use by: ${holder:-unknown}; gave up after ${wait}s" >&2
            return 1
        fi
        if [ "$said" != "$holder" ]; then
            echo "[integ-lock] ../Toolasha-integ is in use by: ${holder:-starting}; waiting (up to ${wait}s)" >&2
            said="$holder"
        fi
        sleep "${INTEG_LOCK_POLL:-5}"
        waited=$((waited + ${INTEG_LOCK_POLL:-5}))
    done
    echo "$BASHPID $(date +%s) $who" >"$dir/holder"
    return 0
}

# integ_lock_release: drops the lock if this shell holds it ($BASHPID, so a subshell holder is told apart).
# Safe to call twice, or without holding it.
integ_lock_release() {
    local dir="${INTEG_LOCK_DIR:-}"
    [ -n "$dir" ] || return 0
    [ "$(cut -d' ' -f1 "$dir/holder" 2>/dev/null)" = "$BASHPID" ] && rm -rf "$dir"
    return 0
}

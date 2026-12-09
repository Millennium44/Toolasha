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
# directory in the git common dir (mkdir is atomic) holding "<pid> <epoch> <who>". Waiters queue first come, first
# served: each writes a ticket named "<epoch-ns>-<pid>" in integ-queue/ and takes the lock only when its ticket is the
# oldest live one (with seven gate runs queued, a free-for-all let late jobs jump ahead and early ones time out). A
# ticket or holder whose process is gone is dropped, and a holder older than 4 hours is taken over. The wait is
# unlimited by default (INTEG_LOCK_WAIT or the second argument, in seconds, caps it).
# Returns 0 on acquire, 1 on timeout.
integ_lock_acquire() {
    local who="$1" wait="${2:-${INTEG_LOCK_WAIT:-0}}" common dir queue ticket holder pid started t first pos
    local waited=0 said=''
    common="$(cd "$(git rev-parse --git-common-dir)" && pwd)" || return 1
    dir="$common/integ-lock"
    queue="$common/integ-queue"
    INTEG_LOCK_DIR="$dir"
    mkdir -p "$queue" || return 1
    ticket="$queue/$(date +%s%N)-$BASHPID"
    echo "$who" >"$ticket"
    INTEG_LOCK_TICKET="$ticket"
    while :; do
        for t in "$queue"/*; do
            [ -e "$t" ] || continue
            kill -0 "${t##*-}" 2>/dev/null || rm -f "$t"
        done
        first="$(ls "$queue" 2>/dev/null | sort | head -n 1)"
        if [ "$queue/$first" = "$ticket" ] && mkdir "$dir" 2>/dev/null; then
            break
        fi
        holder="$(cat "$dir/holder" 2>/dev/null)"
        pid="${holder%% *}"
        started="$(echo "$holder" | cut -d' ' -f2)"
        if [ -n "$holder" ] && { ! kill -0 "$pid" 2>/dev/null || [ $(($(date +%s) - started)) -gt 14400 ]; }; then
            echo "[integ-lock] taking over a stale lock ($holder)" >&2
            # Only if it is still the holder judged stale, so a lock someone else just took is left alone.
            [ "$(cat "$dir/holder" 2>/dev/null)" = "$holder" ] && rm -rf "$dir"
            continue
        fi
        if [ "$wait" -gt 0 ] && [ "$waited" -ge "$wait" ]; then
            rm -f "$ticket"
            echo "[integ-lock] ../Toolasha-integ is still in use by: ${holder:-unknown}; gave up after ${wait}s" >&2
            return 1
        fi
        pos="$(ls "$queue" 2>/dev/null | sort | grep -n -F -x "${ticket##*/}" | cut -d: -f1)"
        if [ "$said" != "$holder|$pos" ]; then
            echo "[integ-lock] ../Toolasha-integ is in use by: ${holder:-starting}; waiting, place ${pos:-?} in line" >&2
            said="$holder|$pos"
        fi
        sleep "${INTEG_LOCK_POLL:-5}"
        waited=$((waited + ${INTEG_LOCK_POLL:-5}))
    done
    rm -f "$ticket"
    echo "$BASHPID $(date +%s) $who" >"$dir/holder"
    return 0
}

# integ_lock_release: drops the lock if this shell holds it ($BASHPID, so a subshell holder is told apart).
# Safe to call twice, or without holding it.
integ_lock_release() {
    local dir="${INTEG_LOCK_DIR:-}"
    [ -n "${INTEG_LOCK_TICKET:-}" ] && rm -f "$INTEG_LOCK_TICKET"
    [ -n "$dir" ] || return 0
    [ "$(cut -d' ' -f1 "$dir/holder" 2>/dev/null)" = "$BASHPID" ] && rm -rf "$dir"
    return 0
}

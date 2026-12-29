#!/usr/bin/env bash
# Helpers sourced by gates.sh, gate-branch.sh, land-stack.sh, open-pr.sh and live-check.sh (see gates-lib.test.js).

# gates_crashed <exit-status> <log-file>
# True when a test run died instead of finishing: non-zero exit, no Vitest summary line, and a crash signature
# (exit 139, a V8 native crash, a dead worker). A run that printed a summary keeps its real result.
gates_crashed() {
    local status="$1" log="$2"
    [ "$status" -ne 0 ] || return 1
    [ "$status" -eq 124 ] && return 1 # killed by gates_run_watched: a hang, not a crash; a rerun would hang again
    if grep -qE '^ *(Test Files|Tests) ' "$log"; then return 1; fi
    [ "$status" -eq 139 ] && return 0
    grep -qE 'Native stack trace|FATAL ERROR|Worker exited unexpectedly|Fatal error in|Check failed|#FailureMessage Object' "$log"
}

# gates_only_timeouts <log-file>
# True when a finished run failed on time limits alone, a test's or a hook's (beforeAll and the like). Vitest prints
# one or more FAIL lines, then the error they share: every such error must be a timeout, and nothing may have been
# thrown outside a test.
gates_only_timeouts() {
    ! grep -qE 'Unhandled (Errors?|Rejection)|Uncaught Exception' "$1" || return 1
    awk '
        /^ *FAIL / { waiting = 1; next }
        waiting && NF { seen = 1; waiting = 0; if ($0 !~ /Error: (Test|Hook) timed out in/) other = 1 }
        END { exit !(seen && !other && !waiting) }
    ' "$1"
}

# gates_write_stamp [gates|quick]
# Records that checks passed on this checkout's HEAD: a file named after the sha in the git common dir (shared by
# every worktree). gates-passed/ is the full gates: guard-bash asks for it on a push to main. quick-passed/ is
# open-pr.sh's quick checks: enough to open a PR, never enough for main. Only a clean tracked tree is stamped; stamps
# older than 14 days are pruned.
gates_write_stamp() {
    local sha common dir kind="${1:-gates}"
    if ! git diff --quiet HEAD || ! git diff --cached --quiet; then
        echo "Tracked tree is dirty: no pass stamp written."
        return 0
    fi
    sha="$(git rev-parse HEAD)" || return 0
    common="$(git rev-parse --git-common-dir)" || return 0
    dir="$common/$kind-passed"
    mkdir -p "$dir" || return 0
    date -u +%Y-%m-%dT%H:%M:%SZ >"$dir/$sha"
    find "$dir" -type f -mtime +14 -delete 2>/dev/null || true
    if [ "$kind" = gates ]; then echo "Pass stamp written for $sha."; else echo "Quick pass stamp written for $sha."; fi
}

# origin_repo
# "owner/name" of origin, for `gh --repo`: in a fork's checkout gh may resolve to the upstream project instead, and a
# PR must never be opened there.
origin_repo() {
    local url
    url="$(git remote get-url origin)" || return 1
    url="${url%/}"
    url="${url%.git}"
    [[ "$url" =~ ([^/:]+/[^/:]+)$ ]] || return 1
    echo "${BASH_REMATCH[1]}"
}

# What a player loads: the paths an in-game check covers, without tests and fixtures.
LIVE_CHECK_PATHS=(src userscript-header.txt library-headers ':(glob)rollup.config*.js'
    ':(exclude,glob)**/*.test.js' ':(exclude)src/__fixtures__')

# live_check_key <base> <head>
# Names the player-visible part of a branch: a patch id over its changes to LIVE_CHECK_PATHS. Merging or rebasing main
# usually leaves it unchanged, but not always (git may draw the same inserted block from another line once the file has
# changed elsewhere). It also misses some edits: a patch id ignores line numbers and whitespace, so moved code or a space
# inside a string keeps it. It only finds a record; live_check_same_code decides whether the code is the checked one.
# Prints nothing when nothing in the game can change. Returns 1 when git cannot say (never read as "nothing changes").
live_check_key() {
    local mb diff key
    mb="$(git merge-base "$1" "$2")" || return 1
    diff="$(git diff --no-color --no-ext-diff --no-renames -U0 "$mb" "$2" -- "${LIVE_CHECK_PATHS[@]}")" || return 1
    [ -n "$diff" ] || return 0
    key="$(printf '%s\n' "$diff" | git patch-id --stable | cut -d' ' -f1)"
    [ -n "$key" ] || return 1
    echo "$key"
}

# live_check_file <key>: where the record for that key is kept (shared by every worktree).
live_check_file() {
    local common
    common="$(cd "$(git rev-parse --git-common-dir)" && pwd)" || return 1
    echo "$common/live-checked/$1"
}

# live_check_same_code <checked-sha> <base> <head>
# True when head's player-visible code is exactly the checked commit's with main merged in: the tree git gets by merging
# <checked-sha> with the merge base of <base> and <head> has no difference from head in LIVE_CHECK_PATHS, and no
# conflict there. Anything git cannot answer is false. CHANGELOG.md's merge driver is switched off: that file is outside
# those paths and the driver is slow.
live_check_same_code() {
    local sha="$1" head="$3" mb out tree rc=0 empty t list scope='' name names=0
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 1
    git cat-file -e "$sha^{commit}" 2>/dev/null || return 1
    mb="$(git merge-base "$2" "$head")" || return 1
    out="$(git -c core.quotePath=false -c merge.changelog.driver=false merge-tree --write-tree --name-only \
        --no-messages "$sha" "$mb" 2>/dev/null)" || rc=$? # 1: it wrote the tree, with conflicts
    [ "$rc" -le 1 ] || return 1
    tree="${out%%$'\n'*}"
    [[ "$tree" =~ ^[0-9a-f]{40}$ ]] || return 1
    git diff --quiet --no-ext-diff --no-textconv --no-renames "$tree" "$head" -- "${LIVE_CHECK_PATHS[@]}" || return 1
    [ "$rc" -eq 1 ] || return 0
    # Equal trees are not enough: a file changed on one side and deleted on the other stays in the merged tree, so a
    # hand resolution that keeps it looks the same. Refuse any conflicted file among those paths.
    empty="$(git hash-object -t tree /dev/null)" || return 1
    for t in "$tree" "$sha" "$mb" "$head"; do
        list="$(git -c core.quotePath=false diff --name-only --no-ext-diff --no-renames "$empty" "$t" -- \
            "${LIVE_CHECK_PATHS[@]}")" || return 1
        scope+="$list"$'\n'
    done
    while IFS= read -r name; do
        [ -n "$name" ] || continue
        names=$((names + 1))
        [[ $'\n'"$scope" != *$'\n'"$name"$'\n'* ]] || return 1
    done <<<"${out:${#tree}}"
    [ "$names" -gt 0 ] # conflicts but no names: cannot tell where they are
}

# live_check_earlier <label> <base> <head>
# Prints "<checked sha> <record file>" for the newest record of this label whose commit still has head's code.
live_check_earlier() {
    local dir name line sha who
    dir="$(live_check_file '')" || return 1
    # shellcheck disable=SC2045 # record names are hex patch ids
    for name in $(ls -t "$dir" 2>/dev/null); do
        IFS= read -r line <"$dir$name" || continue
        # "<time> <label> <sha>"; the label may hold spaces
        sha="${line##* }"
        who="${line% *}"
        who="${who#* }"
        [ "$who" = "$1" ] || continue
        if live_check_same_code "$sha" "$2" "$3"; then
            echo "$sha $dir$name"
            return 0
        fi
    done
    return 1
}

# live_check_record_holds <record file> <base> <head>
# Whether a record found by its key still counts for head: head's code must be the recorded commit's
# (live_check_same_code). When that commit no longer exists here there is nothing to compare, and the key alone counts.
# A record without a commit, or a git failure, does not count.
live_check_record_holds() {
    local line sha type
    IFS= read -r line <"$1" || return 1
    sha="${line##* }"
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 1
    type="$(git cat-file --batch-check='%(objecttype)' <<<"$sha")" || return 1
    [ "$type" != "$sha missing" ] || return 0
    live_check_same_code "$sha" "$2" "$3"
}

# live_check_require <label> <base> <head>
# Prints the in-game check recorded for the branch and returns 0, or says how to record one and returns 1. A branch
# that changes nothing a player loads needs none.
live_check_require() {
    local label="$1" key file found note=''
    key="$(live_check_key "$2" "$3")" || {
        echo "$label: could not work out what it changes in the game"
        return 1
    }
    if [ -z "$key" ]; then
        echo "$label: changes nothing in the game; no in-game check needed"
        return 0
    fi
    file="$(live_check_file "$key")" || return 1
    if [ ! -s "$file" ] || ! live_check_record_holds "$file" "$2" "$3"; then
        file=''
        if found="$(live_check_earlier "$label" "$2" "$3")"; then
            file="${found#* }"
            note=" (checked at ${found:0:9}; only main has come in since)"
        fi
    fi
    if [ -z "$file" ]; then
        echo "$label: no in-game check is recorded for this code. Check it on the test server, then run:" \
            "bash scripts/live-check.sh <pr> \"<what was checked>\" (or --none \"<why it cannot be checked>\")"
        return 1
    fi
    echo "$label: $(tail -n +2 "$file" | tr '\n' ' ' | sed 's/ *$//')$note"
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

# integ_pr_claimed <pr>
# True (and prints who) when a live land-stack run holds the integ lock or waits in its queue with this PR number in
# its job name ("land-stack 12 13"), so a second landing of the same PR is refused rather than queued behind the first
# (2026-12-09). A holder or ticket whose process is gone does not count. Call it before integ_lock_acquire.
integ_pr_claimed() {
    local pr="$1" common f who pid
    common="$(cd "$(git rev-parse --git-common-dir)" && pwd)" || return 1
    for f in "$common/integ-lock/holder" "$common/integ-queue"/*; do
        [ -f "$f" ] || continue
        if [ "${f##*/}" = holder ]; then
            pid="$(cut -d' ' -f1 "$f")"
            who="$(cut -d' ' -f3- "$f")"
        else
            pid="${f##*-}"
            who="$(cat "$f")"
        fi
        kill -0 "$pid" 2>/dev/null || continue
        case " $who " in
            " land-stack $pr "* | " land-stack "*" $pr "*)
                echo "$who (pid $pid)"
                return 0
                ;;
        esac
    done
    return 1
}

# gates_kill_tree <pid>
# Kills a process and every descendant, not only its direct children (`pkill -P` stops at one level, so a grandchild
# outlived the watchdog and the lock it released). Each process is stopped before its children are listed, so it
# cannot spawn a new one in between, then killed after them. What a Windows program started is not among the children
# `ps` lists, so taskkill ends those.
gates_kill_tree() {
    local p="$1" c winpid
    kill -STOP "$p" 2>/dev/null || true
    # `ps -ef` (UID PID PPID ...) works on Linux and in Git Bash, which has no pgrep.
    for c in $(ps -ef 2>/dev/null | awk -v p="$p" '$3 == p { print $2 }'); do
        gates_kill_tree "$c"
    done
    winpid="$(cat "/proc/$p/winpid" 2>/dev/null || true)"
    if [ -n "$winpid" ] && command -v taskkill >/dev/null 2>&1; then
        taskkill //T //F //PID "$winpid" >/dev/null 2>&1 || true
    fi
    kill -9 "$p" 2>/dev/null || true
}

# gates_refresh_lock
# Dates the lock of a gates run (GATES_LOCK, set by gates.sh) to now: the session's guard takes one of 30 minutes ago for
# a dead run's, and a run may wait longer than that for its turn or for GitHub.
gates_refresh_lock() {
    [ -z "${GATES_LOCK:-}" ] || printf '%(%s)T\n' -1 >"$GATES_LOCK"
}

# The command gates_run_watched is running, for a caller that is interrupted: it would go on alone
GATES_WATCHED_PID=''

# gates_run_watched<log-file> <command> [args...]
# Runs the command with stdout and stderr in the log and kills its process tree when the log has not grown for
# GATES_SILENCE_SECONDS (default 600), so a hung Vitest cannot hold the shared integ lock for an hour (2026-12-09, 45
# minutes until killed by hand). Prints "vitest silent for N min, killed" and returns 124; otherwise the command's own
# status. GATES_WATCH_POLL (default 1) is the check interval in seconds. What heavy-queue.mjs says is shown as well, or
# a run waiting for its turn would look like one that hangs.
gates_run_watched() {
    local log="$1" limit="${GATES_SILENCE_SECONDS:-600}" poll="${GATES_WATCH_POLL:-1}" pid size last=-1 changed msg line said='' status=0
    shift
    "$@" >"$log" 2>&1 &
    pid=$!
    GATES_WATCHED_PID=$pid
    changed=$SECONDS
    while kill -0 "$pid" 2>/dev/null; do
        sleep "$poll"
        gates_refresh_lock
        size="$(wc -c <"$log" 2>/dev/null || echo 0)"
        if [ "$size" != "$last" ]; then
            last="$size"
            changed=$SECONDS
            line="$(head -c 20000 "$log" 2>/dev/null | grep '^\[heavy-queue\]' | tail -n 1 || true)"
            [ "$line" = "$said" ] || echo "$line"
            said="$line"
        elif [ $((SECONDS - changed)) -ge "$limit" ]; then
            if [ "$limit" -ge 60 ]; then
                msg="vitest silent for $(((limit + 59) / 60)) min, killed"
            else
                msg="vitest silent for ${limit} s, killed"
            fi
            gates_kill_tree "$pid"
            wait "$pid" 2>/dev/null || true
            GATES_WATCHED_PID=''
            echo "$msg" | tee -a "$log"
            return 124
        fi
    done
    wait "$pid" || status=$?
    GATES_WATCHED_PID=''
    return "$status"
}

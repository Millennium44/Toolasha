# shellcheck shell=bash
# Runs the full suite of one commit on GitHub instead of on this PC. Sourced by gates.sh, after gates-lib.sh.
#
#   github_suite_begin <sha>   pushes the commit to a temporary branch, gate/<sha>, so ci.yml runs on it
#   github_suite_wait          0: every job passed. 1: a job failed. 2: no result, so the suite has to run here
#   github_suite_cleanup       deletes that branch, and only if this run made it. Safe to call twice.
#
# begin returns 1 when there is nothing to wait for. GITHUB_SUITE_WHY says why there is no result.
# Only a finished, successful run of exactly this commit is a pass (scripts/github-runs.mjs decides). Whatever cannot
# be read, or never came, is "no result", never a pass.
# Limits in seconds: GATES_GITHUB_LIMIT for github_suite_wait (the jobs before it may have waited long for a turn), GATES_GITHUB_START for it to show up (also how long GitHub
# may stay out of reach). A GATES_GITHUB_POLL below 15 is for tests only.

GITHUB_SUITE_WHY=''
GITHUB_SUITE_SHA=''
GITHUB_SUITE_MINE='' # yes: this run made the branch. maybe: the push was cut short, so look before deleting
GITHUB_SUITE_PASSED=''

# Nothing here may hang: the integration worktree's lock is held meanwhile
_github_net() { GIT_TERMINAL_PROMPT=0 HUSKY=0 timeout -k 5 "${GATES_GITHUB_NET:-60}" "$@"; }

_github_runs() { # everything GitHub has on the commit, as JSON
    _github_net gh api "repos/$GITHUB_SUITE_REPO/actions/workflows/ci.yml/runs?head_sha=$GITHUB_SUITE_SHA&per_page=100"
}

_github_jobs() { _github_net gh api "repos/$GITHUB_SUITE_REPO/actions/runs/$1/jobs?per_page=100"; }

# With MSYS_NO_PATHCONV set, Git Bash hands node a /c/... path it cannot open
_github_read() { env -u MSYS_NO_PATHCONV node "$GITHUB_SUITE_DIR/github-runs.mjs" "$@"; }

# Prints the commit the temporary branch is at on origin, or nothing. Returns non-zero when origin cannot be asked.
_github_branch_at() {
    local out
    out="$(_github_net git ls-remote origin "refs/heads/gate/$GITHUB_SUITE_SHA" 2>/dev/null)" || return 1
    echo "${out%%[[:space:]]*}"
}

github_suite_begin() {
    local runs id jobs at out rc=0 owner=mine passed
    GITHUB_SUITE_SHA="$1"
    GITHUB_SUITE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    GITHUB_SUITE_WHY='GitHub could not be reached'
    GITHUB_SUITE_REPO="$(origin_repo)" || return 1
    runs="$(_github_runs 2>/dev/null)" || return 1
    passed="$(_github_read passed "$1" <<<"$runs")" || return 1
    for id in $passed; do
        jobs="$(_github_jobs "$id" 2>/dev/null)" || continue
        if [ "$(_github_read full <<<"$jobs")" = yes ]; then
            echo "GitHub already passed ${1:0:9}: https://github.com/$GITHUB_SUITE_REPO/actions/runs/$id"
            GITHUB_SUITE_PASSED=1
            return 0
        fi
    done
    at="$(_github_branch_at)" || return 1
    if [ -z "$at" ]; then
        GITHUB_SUITE_MINE=maybe
        # Never forced. --porcelain marks a branch this push created with "*", and one it could not move with "!"
        out="$(_github_net git push --porcelain origin "$1:refs/heads/gate/$1" 2>&1)" || rc=$?
        if [ "$rc" -eq 0 ] && grep -q '^\*' <<<"$out"; then
            GITHUB_SUITE_MINE=yes
        else
            GITHUB_SUITE_WHY="gate/${1:0:9} could not be pushed: $(grep -E '^!|remote:|error:|fatal:' <<<"$out" | head -n 3 | tr '\n\t' '  ')"
            # A push cut short may have made the branch all the same: "maybe" stays, and cleanup looks
            [ "$rc" -eq 0 ] || grep -q '^!' <<<"$out" || return 1
            GITHUB_SUITE_MINE=''
            # Refused, unless another run of the gates made the branch a moment ago
            at="$(_github_branch_at)" || return 1
            [ -n "$at" ] || return 1
        fi
    fi
    if [ -z "$GITHUB_SUITE_MINE" ]; then
        owner=shared
        echo "gate/$1 is on origin already: waiting for its run, and leaving the branch." \
            "If no other gates run is going, delete it by hand."
    fi
    GITHUB_SUITE_KNOWN="$(_github_read known "$1" "$owner" <<<"$runs")" || return 1
    GITHUB_SUITE_WHY=''
    GITHUB_SUITE_SINCE=$SECONDS
    echo "GitHub is testing ${1:0:9}"
}

# The failed jobs of a run, with the lines that say what failed. Job logs carry a time in front of each line and colors.
_github_report() { # <run id>
    local jobs id name log lines
    jobs="$(_github_jobs "$1" 2>/dev/null)" || {
        echo "(the failed jobs could not be read)"
        return 0
    }
    while read -r id name; do
        [ -n "$id" ] || continue
        echo "FAIL job $name"
        log="$(_github_net gh api --allow-escape-sequences "repos/$GITHUB_SUITE_REPO/actions/jobs/$id/logs" 2>/dev/null |
            tr -d '\r' | sed -E 's/^[0-9]{4}-[0-9-]+T[0-9:.]+Z //; s/\x1b\[[0-9;]*[A-Za-z]//g')" || log=''
        lines="$(grep -aE '^ *(FAIL|×) |^ *(Test Files|Tests) ' <<<"$log" | head -n 25)" || true
        [ -n "$lines" ] || lines="$(grep -aE '##\[error\]' <<<"$log" | head -n 10)" || true
        echo "${lines:-(nothing to show from its log)}"
    done < <(_github_read failed <<<"$jobs")
}

github_suite_wait() {
    local runs line state id conclusion url jobs full reached=$SECONDS said='' poll="${GATES_GITHUB_POLL:-15}"
    local start="${GATES_GITHUB_START:-180}" limit="${GATES_GITHUB_LIMIT:-1800}" began=$SECONDS
    [ -z "$GITHUB_SUITE_PASSED" ] || return 0
    while :; do
        # Only an answer that could be read to the end counts as one
        state=unread
        if runs="$(_github_runs 2>/dev/null)" &&
            line="$(_github_read verdict "$GITHUB_SUITE_SHA" "$GITHUB_SUITE_KNOWN" <<<"$runs" 2>/dev/null)"; then
            read -r state id conclusion url <<<"$line"
            if [ "$state" = passed ]; then
                { jobs="$(_github_jobs "$id" 2>/dev/null)" && full="$(_github_read full <<<"$jobs" 2>/dev/null)"; } ||
                    state=unread
            fi
        fi
        [ "$state" = unread ] || reached=$SECONDS
        case "$state" in
            passed)
                if [ "$full" = yes ]; then
                    echo "GitHub passed ${GITHUB_SUITE_SHA:0:9}: $url"
                    return 0
                fi
                GITHUB_SUITE_WHY="GitHub's run succeeded without running every job: $url"
                return 2
                ;;
            failed)
                echo "GitHub's run ended in $conclusion: $url"
                _github_report "$id"
                return 1
                ;;
            unusable)
                GITHUB_SUITE_WHY="GitHub's run ended as $conclusion: $url"
                return 2
                ;;
            running)
                [ "$said" = "$id" ] || echo "waiting for $url"
                said="$id"
                ;;
            none)
                if [ $((SECONDS - GITHUB_SUITE_SINCE)) -ge "$start" ]; then
                    GITHUB_SUITE_WHY="no run appeared on GitHub in $((SECONDS - GITHUB_SUITE_SINCE)) s"
                    return 2
                fi
                ;;
            *)
                if [ $((SECONDS - reached)) -ge "$start" ]; then
                    GITHUB_SUITE_WHY="GitHub could not be reached for $((SECONDS - reached)) s"
                    return 2
                fi
                ;;
        esac
        if [ $((SECONDS - began)) -ge "$limit" ]; then
            GITHUB_SUITE_WHY="GitHub's run had not finished after $((SECONDS - began)) s of waiting"
            return 2
        fi
        gates_refresh_lock
        # In the background, so an interruption is acted on at once
        sleep "$poll" &
        wait $! || true
    done
}

github_suite_cleanup() {
    local at
    [ -n "$GITHUB_SUITE_MINE" ] || return 0
    for _ in 1 2 3; do
        at="$(_github_branch_at)" || continue
        if [ -z "$at" ] || _github_net git push -q origin ":refs/heads/gate/$GITHUB_SUITE_SHA" >/dev/null 2>&1; then
            GITHUB_SUITE_MINE=''
            return 0
        fi
    done
    echo "gate/$GITHUB_SUITE_SHA could not be deleted from origin; delete it by hand"
    GITHUB_SUITE_MINE=''
}

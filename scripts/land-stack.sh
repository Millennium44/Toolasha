#!/usr/bin/env bash
# Land a stack of already-reviewed PRs onto main (maintainer's session only).
#
#   bash scripts/land-stack.sh [--push] <pr> [<pr> ...]      (argument order = landing order)
#
# A PR may target the branch of a PR listed before it (a stack); its own commits are then the ones after
# that PR's head, and GitHub marks it merged into that branch.
# A PR cut from an OLDER head of that PR (it was rebased or grew commits since) is restacked: only its own
# commits are replayed onto the parent's current head, and --push force-with-lease's its branch there.
#
# A PR whose branch contains merge commits (Auto-fix resolves conflicts by merging main into it) cannot be
# cherry-picked. It is landed as a real merge instead: `git merge --no-ff refs/pr/<n>` onto the stack, CHANGELOG.md
# rebuilt as the stack's own file plus the PR's entries (scripts/changelog-pr-entries.mjs, the union driver mangles
# them), then the same gates. Its branch is not pushed; main's push contains the PR head, so GitHub marks it merged.
# Its tree outside CHANGELOG.md is checked to be the stack plus exactly the PR's own changes (see
# check_patch_identity). A merge PR cannot be stacked on another PR, nor another PR on it.
#
# A PR with no CI because it conflicts with main (GitHub runs no checks on a conflicting PR), not stacked, whose
# conflict is CHANGELOG.md alone, is synced first: main is merged into its branch in the integration worktree
# (changelog merge driver, CHANGELOG.md rebuilt with changelog-pr-entries.mjs, Prettier), and with --push that merge
# commit is pushed to the PR branch (fast-forward only, never forced); the run then stops with exit 3 so CI can run
# on it. Rerun once green. Such a PR contains a merge commit, so on that rerun it lands through the merge path above
# (its only conflict resolution is CHANGELOG.md, which that path rebuilds and excludes from its patch check).
# Any other conflicting file refuses, naming the files. Without --push it only reports what it would push.
#
# Works in the integration worktree ../Toolasha-integ (next to the main checkout), so the main
# checkout and its dev build stay untouched. Without --push it stops after the full gates and prints
# the plan. With --push it re-checks that nothing moved, then pushes the PR branches in one atomic push and then main:
# each PR branch is force-with-lease'd from its old head to its stacked commit, then main to the top,
# so GitHub marks every PR merged. Afterwards each other open PR of the same author that conflicts with main on
# CHANGELOG.md alone gets main merged into its branch the same way (fast-forward push, one line each; --no-sync-others
# skips it). A PR already merged, or held or queued by another land-stack run, is refused before the lock is taken.
#
# A run whose PRs hold both a commit and the commit that reverts it stops before CI is read (check_revert_pairs):
# release-please lists the first in the public notes although the change is gone. --allow-reverts lands it anyway.
#
# With --push, every PR that changes what a player loads needs an in-game check on record (scripts/live-check.sh), or
# the run stops before it waits for the lock. On 2026-12-27 two landings were queued with a check still to do. The
# record follows the code, not the commit: merging main into the branch keeps it, editing the code needs a new one.
#
# Worst failure to avoid: pushing something that did not pass the gates, or overwriting a PR branch
# someone else moved. Refusing too often is the mild failure; every check below errs toward refusing.
set -euo pipefail
# Give way to a game on this machine (yield-to-game.sh)
if [ -f "$(dirname "$0")/yield-to-game.sh" ]; then . "$(dirname "$0")/yield-to-game.sh"; fi

PUSH=0
SKIP_CI=0
SYNC_OTHERS=1
ALLOW_REVERTS=0
PRS=()
declare -A REVIEWED_BY_HAND
want_reviewed=0
for arg in "$@"; do
    if [ "$want_reviewed" -eq 1 ]; then
        REVIEWED_BY_HAND[$arg]=1
        want_reviewed=0
        continue
    fi
    case "$arg" in
        --reviewed) want_reviewed=1 ;;
        --push) PUSH=1 ;;
        --skip-ci) SKIP_CI=1 ;;
        --no-sync-others) SYNC_OTHERS=0 ;;
        --allow-reverts) ALLOW_REVERTS=1 ;;
        -h | --help) PRS=(); break ;;
        '' | *[!0-9]*) echo "Not a PR number: $arg" >&2; exit 2 ;;
        *) PRS+=("$arg") ;;
    esac
done
if [ "${#PRS[@]}" -eq 0 ]; then
    echo "Usage: bash scripts/land-stack.sh [--push] [--skip-ci] [--allow-reverts] <pr> [<pr> ...]"
    echo "  --reviewed <pr>: the maintainer accepted a hand check of a head Codex has not reviewed (repeatable)."
    echo "  --no-sync-others: after a --push, do not merge main into your other open PRs that now conflict on CHANGELOG.md alone."
    echo "  --allow-reverts: land a commit together with its revert; the release notes may then list the reverted change."
    echo "  --skip-ci: only when GitHub Actions is down and the maintainer said so; the full gates still run, tests here."
    echo "  Order of the PR numbers is the landing order. Without --push, stops after gates and prints the plan."
    exit 2
fi

die() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "==> $*"; }

# Main repo root even when run from a linked worktree (the common git dir is <root>/.git).
COMMON_DIR="$(cd "$(git rev-parse --git-common-dir)" && pwd)"
ROOT="$(dirname "$COMMON_DIR")"
INTEG="$(dirname "$ROOT")/Toolasha-integ"

# Leave the integration worktree clean whatever way the run ends. It is this script's own scratch tree, and a
# tracked file left modified (a CHANGELOG.md with ten entries missing, 2026-11-12) is carried silently into the
# next branch checked out there. Reported first, so a leftover is seen rather than just reverted.
leave_integ_clean() {
    [ -d "$INTEG" ] || return 0
    local dirty
    dirty="$(git -C "$INTEG" status --porcelain --untracked-files=no 2>/dev/null)"
    [ -z "$dirty" ] && return 0
    echo "==> Integration worktree had uncommitted changes on exit; restoring tracked files:" >&2
    git -C "$INTEG" diff --stat >&2 || true
    git -C "$INTEG" cherry-pick --abort >/dev/null 2>&1 || true
    git -C "$INTEG" merge --abort >/dev/null 2>&1 || true
    git -C "$INTEG" checkout -q -- . 2>/dev/null || git -C "$INTEG" reset -q --hard 2>/dev/null || true
}

REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
OWNER="${REPO%%/*}"
NAME="${REPO##*/}"

# Per-PR state, indexed by PR number.
declare -A HEAD_SHA BRANCH STACKED_SHA PRE_SHA ENTRIES PARENT PAST_HEADS MERGE_PR
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Every head a PR has had that GitHub still records: its current head plus both sides of each force push.
# Cached per PR in PAST_HEADS. Objects that cannot be fetched are dropped. Run inside a checkout.
parent_heads() { # <pr>
    local p="$1" oid
    if [ -z "${PAST_HEADS[$p]+set}" ]; then
        local list="${HEAD_SHA[$p]}"
        for oid in $(gh api graphql -F owner="$OWNER" -F name="$NAME" -F number="$p" -f query='
query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
timelineItems(itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT],first:100){nodes{... on HeadRefForcePushedEvent{
beforeCommit{oid} afterCommit{oid}}}}}}}' \
            --jq '.data.repository.pullRequest.timelineItems.nodes[]|.beforeCommit.oid,.afterCommit.oid' 2>/dev/null); do
            git cat-file -e "$oid^{commit}" 2>/dev/null || git fetch -q origin "$oid" 2>/dev/null || continue
            list="$list $oid"
        done
        PAST_HEADS[$p]="$list"
    fi
    echo "${PAST_HEADS[$p]}"
}

# Where a PR's own commits start: its merge-base with main, or, for a PR stacked on an earlier PR of this run,
# the newest point it shares with ANY head that PR has had. A child cut from an older parent head (the parent
# was rebased and force-pushed since) then replays only its own commits onto the parent's current head: a
# restack. With only the current head, the parent's old commits counted as the child's and the picks conflicted.
# Run inside a checkout.
range_base() { # <pr> [commit, default refs/pr/<pr>]
    local n="$1" tip="${2:-refs/pr/$1}"
    if [ -z "${PARENT[$n]:-}" ]; then
        git merge-base origin/main "$tip"
        return
    fi
    local best h b
    best="$(git merge-base "refs/pr/${PARENT[$n]}" "$tip")"
    for h in $(parent_heads "${PARENT[$n]}"); do
        b="$(git merge-base "$h" "$tip" 2>/dev/null)" || continue
        # Keep the newest: every fork point lies on the tip's own history
        git merge-base --is-ancestor "$best" "$b" && best="$b"
    done
    echo "$best"
}

# Prints a note when a stacked PR's fork point is not its parent's current head. Run inside a checkout.
note_restack() { # <pr> <fork point>
    local n="$1" fork="$2"
    [ -n "${PARENT[$n]:-}" ] || return 0
    git merge-base --is-ancestor "refs/pr/${PARENT[$n]}" "refs/pr/$n" && return 0
    echo "PR #$n was cut from an older head of #${PARENT[$n]} (${fork:0:9}); restacking its own commits onto #${PARENT[$n]}'s current head"
}

# Stable patch id of a diff between two commits, ignoring the given pathspec excludes. Position-independent,
# so a patch that moved to a different line (main moved) still compares equal. Run inside a checkout.
patch_id() { # <from> <to> [excluded path ...]
    local from="$1" to="$2"
    shift 2
    local spec=('.') p
    for p in "$@"; do spec+=(":!$p"); done
    git diff --no-color "$from" "$to" -- "${spec[@]}" | git patch-id --stable | cut -d' ' -f1
}

# --- integration worktree -------------------------------------------------------------------------
setup_worktree() {
    if [ ! -d "$INTEG" ]; then
        note "Creating integration worktree $INTEG"
        git -C "$ROOT" worktree add --detach "$INTEG" origin/main
        die "Integration worktree created. Run 'npm ci' in $INTEG, then run this script again."
    fi
    [ -d "$INTEG/node_modules" ] || die "$INTEG has no node_modules. Run 'npm ci' there, then run this script again."
    [ -z "$(git -C "$INTEG" status --porcelain)" ] || die "$INTEG has uncommitted changes; clean it first."
}

# --- a. PR state ------------------------------------------------------------------------------------
check_pr_state() { # <pr>
    local n="$1" info state base oid ref cross
    info="$(gh pr view "$n" --json state,baseRefName,headRefOid,headRefName,isCrossRepository \
        --jq '[.state,.baseRefName,.headRefOid,.headRefName,.isCrossRepository]|@tsv')"
    IFS=$'\t' read -r state base oid ref cross <<<"$info"
    [ "$state" = "OPEN" ] || die "PR #$n is $state, not OPEN"
    if [ "$base" != "main" ]; then
        # A stacked PR: its base must be the branch of a PR landed earlier in this same run
        local p
        for p in "${PRS[@]}"; do
            [ "$p" = "$n" ] && break
            [ "${BRANCH[$p]:-}" = "$base" ] && PARENT[$n]="$p"
        done
        [ -n "${PARENT[$n]:-}" ] || die "PR #$n targets $base, not main or the branch of an earlier PR in this run"
    fi
    [ "$cross" = "false" ] || die "PR #$n is from a fork; refusing (cannot push its branch)"
    HEAD_SHA[$n]="$oid"
    BRANCH[$n]="$ref"
    git -C "$INTEG" fetch -q origin "+pull/$n/head:refs/pr/$n"
    [ "$(git -C "$INTEG" rev-parse "refs/pr/$n")" = "$oid" ] || die "PR #$n head moved while fetching; retry"
    if [ -n "$(git -C "$INTEG" rev-list --merges "origin/main..refs/pr/$n")" ]; then
        # Landed as a merge, not cherry-picked (see the header)
        [ -z "${PARENT[$n]:-}" ] || die "PR #$n contains merge commits and is stacked on #${PARENT[$n]}; land it alone"
        MERGE_PR[$n]=1
        echo "PR #$n contains merge commits; it will be landed as a merge"
    fi
    if [ -n "${PARENT[$n]:-}" ] && [ -n "${MERGE_PR[${PARENT[$n]}]:-}" ]; then
        die "PR #$n is stacked on #${PARENT[$n]}, which is landed as a merge; land them separately"
    fi
}

# --- a2. a commit and its revert ------------------------------------------------------------------------
# Refuses a run whose PRs hold both a commit and its revert. A revert is matched to an earlier commit by the sha its
# body names, or by the subject it repeats: a rebase or a landing changes the sha but not the subject. A revert of
# something already on main is untouched. Run inside a checkout, after every PR head is fetched.
check_revert_pairs() {
    local n c e i base subject text named pairs=""
    local type_re='^[a-z]+(\([^)]*\))?!?: (.*)$' quoted_re='^Revert "(.*)"$' colon_re='^[Rr]evert(\([^)]*\))?!?: (.*)$'
    local sha_re='This reverts commit ([0-9a-f]{7,40})'
    local shas=() subjects=()
    for n in "${PRS[@]}"; do
        if [ -n "${MERGE_PR[$n]:-}" ]; then base=origin/main; else base="$(range_base "$n")"; fi
        for c in $(git rev-list --reverse --topo-order --no-merges "$base..refs/pr/$n"); do
            subject="$(git log -1 --format=%s "$c")"
            named=""
            [[ "$(git log -1 --format=%b "$c")" =~ $sha_re ]] && named="${BASH_REMATCH[1]}"
            text=""
            if [[ "$subject" =~ $quoted_re ]]; then text="${BASH_REMATCH[1]}"; elif [[ "$subject" =~ $colon_re ]]; then text="${BASH_REMATCH[2]}"; fi
            [[ "$text" =~ $type_re ]] && text="${BASH_REMATCH[2]}"
            if [ -n "$named$text" ]; then
                for i in "${!shas[@]}"; do
                    e="${subjects[$i]}"
                    [[ "$e" =~ $type_re ]] && e="${BASH_REMATCH[2]}"
                    if { [ -n "$named" ] && [[ "${shas[$i]}" == "$named"* ]]; } || { [ -n "$text" ] && [ "$e" = "$text" ]; }; then
                        pairs+="  ${shas[$i]:0:9} ${subjects[$i]}"$'\n'"    reverted by ${c:0:9} $subject (PR #$n)"$'\n'
                        break
                    fi
                done
            fi
            shas+=("$c")
            subjects+=("$subject")
        done
    done
    [ -n "$pairs" ] || return 0
    if [ "$ALLOW_REVERTS" -eq 1 ]; then
        note "Landing a commit together with its revert (--allow-reverts):"
        printf '%s' "$pairs"
        return 0
    fi
    printf '%s' "$pairs" >&2
    die "this run holds a commit and its revert; the release notes would list a change that is gone. Drop both from the PR branch, or pass --allow-reverts"
}

# --- b. CI ------------------------------------------------------------------------------------------
# Number of "### " entries in the Unreleased section of a CHANGELOG.md file.
count_file_entries() { # <file>
    awk '/^## Unreleased/{u=1;next} u&&/^## /{u=0} u&&/^### /{c++} END{print c+0}' "$1"
}

# Undo a half-done sync in the integration worktree: drop the merge state and go back to where it was.
sync_restore() { # <orig sha>
    git -C "$INTEG" merge --abort >/dev/null 2>&1 || true
    git -C "$INTEG" checkout -q --detach "$1"
}

# A PR with no checks because it conflicts with main: when the conflict is CHANGELOG.md alone, merge main into its
# branch here (see the header). Returns when the PR is not in that state (the caller then fails as before); exits 3
# after a sync (pushed, or only described without --push).
sync_changelog_conflict() { # <pr> [others]
    local n="$1" mode="${2:-}" mstate orig files before added expected after sha rb
    mstate="$(gh pr view "$n" --json mergeable,mergeStateStatus --jq '"\(.mergeable) \(.mergeStateStatus)"')" || return 0
    case "$mstate" in
        "CONFLICTING "*) ;;
        "UNKNOWN "*) die "PR #$n: no CI, and GitHub has not computed whether it conflicts yet; retry in a minute" ;;
        *) return 0 ;; # mergeable: the missing CI is something else
    esac
    # check_pr_state refused forks and fetched refs/pr/$n; the remote branch must still be the PR head
    [ "$(git -C "$INTEG" rev-parse "refs/pr/$n")" = "${HEAD_SHA[$n]}" ] || die "PR #$n head moved; retry"
    rb="$(git -C "$INTEG" ls-remote origin "refs/heads/${BRANCH[$n]}" | cut -f1)"
    [ "$rb" = "${HEAD_SHA[$n]}" ] || die "PR #$n: branch ${BRANCH[$n]} is at ${rb:-<missing>}, not the PR head; retry"
    note "PR #$n: no CI and it conflicts with main; checking whether CHANGELOG.md is the only conflict"
    orig="$(git -C "$INTEG" rev-parse HEAD)"
    git -C "$INTEG" config --get merge.changelog.driver >/dev/null ||
        (cd "$INTEG" && node "$SCRIPT_DIR/setup-merge-driver.mjs") || die "could not register the changelog merge driver"
    git -C "$INTEG" checkout -q --detach "refs/pr/$n"
    if git -C "$INTEG" merge --no-ff --no-commit origin/main >/dev/null 2>&1; then
        files=""
    else
        files="$(git -C "$INTEG" diff --name-only --diff-filter=U)"
        [ -n "$files" ] || files="<unknown>"
    fi
    if [ -n "$files" ] && [ "$files" != "CHANGELOG.md" ]; then
        sync_restore "$orig"
        die "PR #$n: conflicts with main in more than CHANGELOG.md (merge by hand): $(tr '\n' ' ' <<<"$files")"
    fi
    if ! git -C "$INTEG" rev-parse -q --verify MERGE_HEAD >/dev/null; then
        sync_restore "$orig"
        die "PR #$n: GitHub reports a conflict but merging main changes nothing; inspect by hand"
    fi
    # CHANGELOG.md = main's file plus the PR's own entries (the same rebuild the merge path uses), then Prettier
    if ! added="$(cd "$INTEG" && node "$SCRIPT_DIR/changelog-pr-entries.mjs" --pr "refs/pr/$n" --base origin/main --write)"; then
        sync_restore "$orig"
        die "PR #$n: could not rebuild CHANGELOG.md: $added"
    fi
    (cd "$INTEG" && npx --no-install prettier --write CHANGELOG.md >/dev/null)
    expected="$(grep -c '^added: ' <<<"$added" || true)"
    before="$(git -C "$INTEG" show origin/main:CHANGELOG.md | awk '/^## Unreleased/{u=1;next} u&&/^## /{u=0} u&&/^### /{c++} END{print c+0}')"
    after="$(count_file_entries "$INTEG/CHANGELOG.md")"
    if grep -qE '^(<<<<<<<|>>>>>>>) ' "$INTEG/CHANGELOG.md" || [ "$after" -ne $((before + expected)) ]; then
        sync_restore "$orig"
        die "PR #$n: rebuilt CHANGELOG.md has $after entries; expected $before on main + $expected from the PR (or conflict markers)"
    fi
    git -C "$INTEG" add CHANGELOG.md
    if [ "$PUSH" -eq 1 ]; then
        HUSKY=0 git -C "$INTEG" -c core.editor=true commit -q --no-verify -m "Merge branch 'main' into ${BRANCH[$n]}" ||
            { sync_restore "$orig"; die "merge commit failed for PR #$n"; }
        sha="$(git -C "$INTEG" rev-parse HEAD)"
        # Fast-forward only: the push fails rather than overwrite a branch that moved
        git -C "$INTEG" push origin "$sha:refs/heads/${BRANCH[$n]}" ||
            { sync_restore "$orig"; die "PR #$n: push of the sync commit was refused (branch moved?); nothing forced"; }
        sync_restore "$orig"
        if [ "$mode" = others ]; then
            echo "PR #$n: synced after the landing: merged main into ${BRANCH[$n]} (CHANGELOG.md was the only conflict) and pushed $sha"
        else
            echo "PR #$n: merged main to clear a CHANGELOG.md conflict and pushed; CI will run on $sha; rerun once green"
        fi
    else
        sync_restore "$orig"
        echo "PR #$n: CHANGELOG.md is the only conflict with main ($before on main + $expected from the PR)."
        echo "PR #$n: with --push this merges main into ${BRANCH[$n]} and pushes it so CI runs; nothing pushed now. Rerun with --push, then again once green."
    fi
    exit 3
}

check_ci() { # <pr>
    local n="$1" rc=0 out
    out="$(gh pr checks "$n" 2>&1)" || rc=$? # 0 all pass or skipped, 8 pending, 1 failing or none
    # CI runs only for PRs into main, so a PR stacked on another has none; the full gates below cover it
    if [ "$rc" -ne 0 ] && [ -n "${PARENT[$n]:-}" ] && grep -q '^no checks reported' <<<"$out"; then
        echo "PR #$n: no CI (stacked on #${PARENT[$n]}; CI runs only for PRs into main), covered by the full gates"
        return
    fi
    # Not stacked, no checks, and GitHub says it conflicts: a conflict is why no CI ran. Sync it if CHANGELOG.md is alone.
    if [ "$rc" -ne 0 ] && [ -z "${PARENT[$n]:-}" ] && grep -q '^no checks reported' <<<"$out"; then
        sync_changelog_conflict "$n"
    fi
    case "$rc" in
        0) echo "PR #$n: CI green" ;;
        8) die "PR #$n: CI checks still pending" ;;
        *) die "PR #$n: CI checks failing (or none reported); see 'gh pr checks $n'" ;;
    esac
}

# --- In-game check ----------------------------------------------------------------------------------
# The in-game check on record for a PR, printed; without one the run stops (only a --push needs it).
check_live() { # <pr> <base> <head>
    local out
    if out="$(live_check_require "PR #$1" "$2" "$3")"; then
        echo "$out"
    elif [ "$PUSH" -eq 1 ]; then
        die "$out"
    else
        echo "$out"
        echo "  (a --push of this PR will be refused until then)"
    fi
}

# Before the lock, so a landing never waits in line only to be refused. Run in the main repo.
check_live_early() { # <pr>
    local n="$1" info base oid
    info="$(gh pr view "$n" --repo "$REPO" --json baseRefName,headRefOid --jq '[.baseRefName,.headRefOid]|@tsv')" ||
        die "could not read the head of PR #$n"
    IFS=$'\t' read -r base oid <<<"$info"
    git fetch -q origin "+refs/heads/$base:refs/remotes/origin/$base" "pull/$n/head" || die "could not fetch PR #$n"
    check_live "$n" "origin/$base" "$oid"
}

# --- c. Codex review --------------------------------------------------------------------------------
# Prints "<reviewed sha> clean|findings|unknown" from Codex's latest summary comment. Exits 3 if no review ran, 1 if
# the comments could not be read.
# clean: a finished review with no unresolved findings. findings: a finished review that found something.
# unknown: anything else (still running, a missing or null flag), which the check refuses.
codex_review_state() { # <pr>
    local bodies
    # Read first: in a pipe a failed lookup looked like a PR with no summary
    bodies="$(gh api "repos/$REPO/issues/$1/comments" --paginate \
        --jq '.[] | select(.user.login|test("^chatgpt-codex-connector")) | .body')" || return 1
    printf '%s\n' "$bodies" |
        node -e '
const body = require("fs").readFileSync(0, "utf8");
const found = [...body.matchAll(/codex-review-state:v1\s*(\{[^\n]*\})/g)];
if (!found.length) process.exit(3);
const s = JSON.parse(found[found.length - 1][1]);
const r = s.code_review || {};
if (!r.commit_sha) process.exit(3);
// "failed" is a review that never ran, as when the plan has none left
if (r.status === "failed") process.exit(3);
const done = r.status === "completed";
const verdict = done && r.has_unresolved_findings === false ? "clean" : done && r.has_unresolved_findings === true ? "findings" : "unknown";
console.log(r.commit_sha + " " + verdict);
'
}

# Prints how many comments on the PR ask Codex for a review.
codex_requests() { # <pr>
    local bodies
    bodies="$(gh api "repos/$REPO/issues/$1/comments" --paginate \
        --jq '.[] | select(.user.login|test("^chatgpt-codex-connector")|not) | .body | gsub("[\r\n]+"; " ")')" || return 1
    printf '%s\n' "$bodies" | grep -ciE '^[[:space:]]*@codex review' || true
}

# Prints "<unresolved> <total> <resolved Codex threads opened on <sha>>" for the PR's review threads.
thread_counts() { # <pr> [reviewed sha]
    local sha="${2:-}"
    # Inlined into the jq filter below (gh's --jq takes no --arg), so it must be plain hex
    case "$sha" in *[!0-9a-f]*) die "not a commit sha: $sha" ;; esac
    gh api graphql -F owner="$OWNER" -F name="$NAME" -F number="$1" -f query='
query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
reviewThreads(first:100){totalCount nodes{isResolved comments(first:1){nodes{author{login} originalCommit{oid}}}}}}}}' \
        --jq '.data.repository.pullRequest.reviewThreads |
"\([.nodes[]|select(.isResolved|not)]|length) \(.totalCount) \([.nodes[]|select(.isResolved)|.comments.nodes[0]|select((.author.login // "")|test("^chatgpt-codex-connector"))|select(.originalCommit.oid == "'"$sha"'")]|length)"'
}

unresolved_threads() { # <pr>
    local counts
    counts="$(thread_counts "$1")"
    echo "${counts%% *}"
}

# A Dependabot PR that touches only package.json / package-lock.json never gets a Codex review. It passes
# check_codex without --reviewed, still needing every review thread resolved; anything else it changes
# (workflows, source) still needs --reviewed.
is_dependabot_lockfile_only() { # <pr>
    local n="$1" login count paths
    login="$(gh pr view "$n" --json author --jq '.author.login' 2>/dev/null)" || return 1
    case "$login" in app/dependabot | dependabot | 'dependabot[bot]') ;; *) return 1 ;; esac
    count="$(gh pr view "$n" --json changedFiles --jq '.changedFiles' 2>/dev/null)" || return 1
    paths="$(gh pr view "$n" --json files --jq '.files[].path' 2>/dev/null)" || return 1
    [ -n "$paths" ] || return 1
    # gh lists at most 100 files: the count must match what it listed, and every one must be a manifest
    [ "$count" = "$(printf '%s\n' "$paths" | grep -c .)" ] || return 1
    ! printf '%s\n' "$paths" | grep -qvE '^(package\.json|package-lock\.json)$'
}

# Reads a Dependabot PR body on stdin and prints the bumped package names, one per line
# (table rows of the form: | [pkg](url) | `old` | `new` |, or an "Updates `pkg` from x to y" line).
dependabot_bumped_packages() {
    sed -n -E -e 's/^\| \[([^]]+)\]\([^)]*\) \| `[^`]*` \| `[^`]*` \|.*$/\1/p' \
        -e 's/^Updates `([^`]+)` from .*$/\1/p' | sort -u
}

# Reads package names on stdin and says which reach players: imported from non-test src/, or named in a
# @require of userscript-header.txt (both read from origin/main in the integration worktree).
report_player_reach() { # <pr>
    local n="$1" pkg any=0 hit reach=()
    while IFS= read -r pkg; do
        [ -n "$pkg" ] || continue
        any=1
        hit="$(git -C "$INTEG" grep -l -F -e "from '$pkg'" -e "from \"$pkg\"" -e "from '$pkg/" -e "from \"$pkg/" \
            origin/main -- src ':!*.test.js' 2>/dev/null | head -1 || true)"
        if [ -n "$hit" ]; then
            reach+=("$pkg (imported from src)")
        elif git -C "$INTEG" show origin/main:userscript-header.txt 2>/dev/null | grep -qF "/npm/$pkg@"; then
            reach+=("$pkg (@require in userscript-header.txt)")
        fi
    done
    if [ "$any" -eq 0 ]; then
        echo "PR #$n: no bump table in the PR body; check by hand whether a bumped package reaches players"
    elif [ "${#reach[@]}" -eq 0 ]; then
        echo "PR #$n: no bumped package is imported from src/ or named in a @require (tooling only)"
    else
        echo "PR #$n: bumped packages that reach players: ${reach[*]}"
    fi
}

check_codex() { # <pr>
    local n="$1" line sha flag threads total own counts asked head="${HEAD_SHA[$n]}"
    if [ -n "${REVIEWED_BY_HAND[$n]:-}" ]; then
        threads="$(unresolved_threads "$n")"
        [ "$threads" = "0" ] || die "PR #$n: $threads unresolved review thread(s)"
        echo "PR #$n: Codex check SKIPPED (--reviewed: head checked by hand, maintainer approved); no unresolved threads"
        return
    fi
    if is_dependabot_lockfile_only "$n"; then
        threads="$(unresolved_threads "$n")"
        [ "$threads" = "0" ] || die "PR #$n: $threads unresolved review thread(s)"
        echo "PR #$n: Codex check SKIPPED (Dependabot, lockfile-only); no unresolved threads"
        gh pr view "$n" --json body --jq '.body' | dependabot_bumped_packages | report_player_reach "$n"
        return
    fi
    # Codex reviews only when asked (maintainer, 2026-12-24): a PR it never looked at, and that nobody asked it to,
    # needs no review from it. Only "no summary" (3) counts as never looked at; a failed lookup does not.
    line="$(codex_review_state "$n")" || {
        [ "$?" -eq 3 ] || die "PR #$n: could not read its Codex review state"
        asked="$(codex_requests "$n")" || die "PR #$n: could not read its comments"
        [ "$asked" = "0" ] || die "PR #$n: a Codex review was asked for and has not arrived"
        threads="$(unresolved_threads "$n")"
        [ "$threads" = "0" ] || die "PR #$n: $threads unresolved review thread(s)"
        echo "PR #$n: no Codex review was asked for; no unresolved threads"
        return
    }
    sha="${line%% *}"
    flag="${line##* }"
    counts="$(thread_counts "$n" "$sha")"
    read -r threads total own <<<"$counts"
    [ "$threads" = "0" ] || die "PR #$n: $threads unresolved review thread(s)"
    case "$flag" in
        clean) ;;
        findings)
            # Codex never rewrites its summary when its threads are resolved, so has_unresolved_findings stays
            # true after every finding was fixed or answered (#1022 needed --reviewed for that). Its findings are
            # inline threads on the commit it reviewed: when that review left at least one thread and every thread
            # on the PR is resolved, they were dealt with. Threads from an earlier round alone do not count.
            [ "${total:-0}" -le 100 ] 2>/dev/null ||
                die "PR #$n: more than 100 review threads; only the first 100 can be checked"
            [ "${own:-0}" -gt 0 ] 2>/dev/null ||
                die "PR #$n: Codex reports unresolved findings on $sha and left no thread there to resolve"
            echo "PR #$n: Codex's summary still reads unresolved, but its $own thread(s) on $sha and all $total on the PR are resolved"
            ;;
        *) die "PR #$n: Codex's review of $sha has not finished (or its summary carries no verdict)" ;;
    esac
    if [ "$sha" = "$head" ]; then
        echo "PR #$n: Codex reviewed the head ($sha); no unresolved threads"
        return
    fi
    # Reviewed a different commit: pass only if the patch is unchanged apart from changelog / bundle-sharing hunks.
    git -C "$INTEG" cat-file -e "$sha^{commit}" 2>/dev/null || git -C "$INTEG" fetch -q origin "$sha" 2>/dev/null ||
        die "PR #$n: Codex reviewed $sha, which is not fetchable, and the head is $head"
    local mb_r mb_h a b
    mb_r="$(cd "$INTEG" && range_base "$n" "$sha")" || die "PR #$n: reviewed commit $sha has no merge-base with its base"
    mb_h="$(cd "$INTEG" && range_base "$n" "$head")"
    a="$(cd "$INTEG" && patch_id "$mb_r" "$sha" CHANGELOG.md scripts/check-bundle-sharing.mjs)"
    b="$(cd "$INTEG" && patch_id "$mb_h" "$head" CHANGELOG.md scripts/check-bundle-sharing.mjs)"
    if [ "$a" != "$b" ]; then
        # The reviewed commit may sit on a PR that has landed since (its patch then counts that PR's commits too,
        # and a rebase shifts context lines). Merge main into both: equal trees outside the changelog and
        # bundle-sharing list mean the head is the reviewed code plus main.
        # A merge that conflicts (exit 1) writes a tree full of markers, which proves nothing: refuse then.
        local ta tb
        ta="$(git -C "$INTEG" merge-tree --write-tree --no-messages origin/main "$sha" 2>/dev/null)" || ta=''
        tb="$(git -C "$INTEG" merge-tree --write-tree --no-messages origin/main "$head" 2>/dev/null)" || tb=''
        if [ -z "$ta" ] || [ -z "$tb" ] || ! git -C "$INTEG" diff --quiet "$ta" "$tb" -- . ':!CHANGELOG.md' \
            ':!scripts/check-bundle-sharing.mjs'; then
            die "PR #$n: Codex reviewed $sha, head is $head, and the patches differ beyond CHANGELOG.md / check-bundle-sharing.mjs"
        fi
        echo "PR #$n: Codex reviewed $sha, head is $head; with main merged into both, the trees match outside changelog/bundle-sharing"
        return
    fi
    echo "PR #$n: Codex reviewed $sha, head is $head; review carries over (patch identical outside changelog/bundle-sharing); no unresolved threads"
}

# --- d. cherry-pick ---------------------------------------------------------------------------------
# Resolve a CHANGELOG.md-only conflict: keep both sides, incoming entry on top.
resolve_changelog_conflict() {
    node -e '
const fs = require("fs");
const t = fs.readFileSync("CHANGELOG.md", "utf8");
const out = t.replace(/<<<<<<< [^\n]*\n([\s\S]*?)=======\n([\s\S]*?)>>>>>>> [^\n]*\n/g,
    (_, ours, theirs) => theirs.replace(/\n*$/, "\n\n") + ours);
fs.writeFileSync("CHANGELOG.md", out);
'
}

pick_commit() { # <commit>
    # --allow-empty keeps a commit that was empty from the start (audit notes); one made empty by the stack still stops
    if HUSKY=0 git cherry-pick --allow-empty "$1" >/dev/null 2>&1; then return; fi
    local files
    files="$(git diff --name-only --diff-filter=U)"
    if [ "$files" = "CHANGELOG.md" ]; then
        resolve_changelog_conflict
        git add CHANGELOG.md
        HUSKY=0 git -c core.editor=true cherry-pick --continue >/dev/null || die "cherry-pick --continue failed for $1"
        return
    fi
    git cherry-pick --abort 2>/dev/null || true
    die "cherry-pick of $1 conflicts in: ${files:-<unknown>}"
}

# A PR with merge commits: merge its head onto the stack, then make CHANGELOG.md the stack's own file plus the
# PR's entries and its own edits to entries already there. The union driver would keep both sides of the file but mangle it. Run inside the integration worktree.
merge_pr() { # <pr>
    local n="$1" out
    PRE_SHA[$n]="$(git rev-parse HEAD)"
    if ! git merge --no-ff --no-commit "refs/pr/$n" >/dev/null 2>&1; then
        local files
        files="$(git diff --name-only --diff-filter=U)"
        # CHANGELOG.md alone is rebuilt below; any other file is a real conflict
        if [ "$files" != "CHANGELOG.md" ]; then
            git merge --abort 2>/dev/null || true
            die "merging PR #$n onto the stack conflicts in: ${files:-<unknown>}"
        fi
    fi
    git rev-parse -q --verify MERGE_HEAD >/dev/null || die "PR #$n is already contained in the stack; nothing to merge"
    # The base is the stack so far (HEAD is unchanged until the commit), so earlier PRs' entries are kept
    out="$(node "$SCRIPT_DIR/changelog-pr-entries.mjs" --pr "refs/pr/$n" --base HEAD --with-edits --write)" ||
        { git merge --abort 2>/dev/null || true; die "could not rebuild CHANGELOG.md for PR #$n: $out"; }
    ENTRIES[$n]=$(($(grep -c '^added: ' <<<"$out" || true) - $(grep -c '^removed: ' <<<"$out" || true)))
    git add CHANGELOG.md
    HUSKY=0 git commit -q --no-verify -m "Merge pull request #$n: ${BRANCH[$n]}" || die "merge commit failed for PR #$n"
    STACKED_SHA[$n]="$(git rev-parse HEAD)"
    echo "PR #$n merged: ${PRE_SHA[$n]:0:9} -> ${STACKED_SHA[$n]:0:9} (${ENTRIES[$n]} changelog entries)"
}

stack_prs() {
    cd "$INTEG"
    git checkout -q --detach origin/main
    local n mb c commits last
    for n in "${PRS[@]}"; do
        if [ -n "${MERGE_PR[$n]:-}" ]; then
            merge_pr "$n"
            continue
        fi
        mb="$(range_base "$n")"
        note_restack "$n" "$mb"
        PRE_SHA[$n]="$(git rev-parse HEAD)"
        commits="$(git rev-list --reverse "$mb..refs/pr/$n")"
        [ -n "$commits" ] || die "PR #$n has no commits beyond main"
        for c in $commits; do pick_commit "$c"; done
        STACKED_SHA[$n]="$(git rev-parse HEAD)"
        # Net titles: a PR that renames an entry removes one title and adds another
        local added removed
        added="$(git diff "$mb" "refs/pr/$n" -- CHANGELOG.md | grep -c '^+### ' || true)"
        removed="$(git diff "$mb" "refs/pr/$n" -- CHANGELOG.md | grep -c '^-### ' || true)"
        ENTRIES[$n]=$((added - removed))
        echo "PR #$n stacked: ${PRE_SHA[$n]:0:9} -> ${STACKED_SHA[$n]:0:9}"
    done
    # Union merges drop the blank line between entries; prettier restores it.
    npx --no-install prettier --write CHANGELOG.md >/dev/null
    if ! git diff --quiet; then
        note "Prettier changed CHANGELOG.md; amending it into the last commit"
        git add CHANGELOG.md
        HUSKY=0 git commit -q --amend --no-edit --no-verify
        last="${PRS[${#PRS[@]} - 1]}"
        STACKED_SHA[$last]="$(git rev-parse HEAD)"
    fi
}

# --- e. patch identity ------------------------------------------------------------------------------
check_patch_identity() {
    local n mb a b
    for n in "${PRS[@]}"; do
        if [ -n "${MERGE_PR[$n]:-}" ]; then
            # What the merge changed on the stack must be what the PR changed relative to main (its own work and
            # any conflict resolutions in its merge commits), nothing more or less. Patch ids ignore line numbers,
            # so the stack having moved is fine. Worst case is a false refusal when an earlier PR of this run
            # touched the same lines; never a false pass.
            mb="$(git merge-base origin/main "refs/pr/$n")"
            a="$(patch_id "$mb" "refs/pr/$n" CHANGELOG.md)"
            b="$(patch_id "${PRE_SHA[$n]}" "${STACKED_SHA[$n]}" CHANGELOG.md)"
            [ "$a" = "$b" ] || die "PR #$n: the merge changed the stack differently from the PR's own changes outside CHANGELOG.md"
            echo "PR #$n: merge changes equal the PR's own changes outside CHANGELOG.md"
            continue
        fi
        mb="$(range_base "$n")"
        a="$(patch_id "$mb" "refs/pr/$n" CHANGELOG.md)"
        b="$(patch_id "${PRE_SHA[$n]}" "${STACKED_SHA[$n]}" CHANGELOG.md)"
        [ "$a" = "$b" ] || die "PR #$n: stacked patch differs from the PR head's patch outside CHANGELOG.md"
        echo "PR #$n: stacked patch identical to head patch outside CHANGELOG.md"
    done
}

# --- f. markers and entry count ---------------------------------------------------------------------
count_entries() { # <rev>
    # Read to the end: an early awk exit closes the pipe, and with pipefail the SIGPIPE'd git show kills the script.
    git show "$1:CHANGELOG.md" | awk '/^## Unreleased/{u=1;next} u&&/^## /{u=0} u&&/^### /{c++} END{print c+0}'
}

check_changelog() {
    if git grep -nE '^(<<<<<<<|>>>>>>>) ' HEAD -- . >/dev/null 2>&1; then
        die "conflict markers found in the stacked tree"
    fi
    local before after expected=0 n
    before="$(count_entries origin/main)"
    after="$(count_entries HEAD)"
    for n in "${PRS[@]}"; do expected=$((expected + ENTRIES[$n])); done
    [ "$after" -eq $((before + expected)) ] ||
        die "Unreleased entries: $before on main + $expected from PRs, but the stack has $after (inspect: grep -n -B1 '^### ' CHANGELOG.md)"
    echo "CHANGELOG.md: $before -> $after entries (+$expected), no conflict markers"
}

# --- g. full checks ---------------------------------------------------------------------------------
run_full_checks() {
    local log tests="${GATES_TESTS:-github}"
    # --skip-ci says GitHub Actions is down, so the suite must not wait for it
    [ "$SKIP_CI" -eq 0 ] || tests=local
    log="$(mktemp -d)/land-stack-checks.log"
    note "Fast check: Prettier + ESLint on the stack's changed files"
    bash "scripts/fast-check.sh" origin/main || die "fast check failed (fix formatting/lint before the full gates)"
    note "Running the full checks script (log: $log)"
    GATES_TESTS="$tests" bash "scripts/gates.sh" >"$log" 2>&1 || { tail -30 "$log" >&2; die "gates failed; full log: $log"; }
    grep -q '^All gates passed\.' "$log" || { tail -30 "$log" >&2; die "gates did not report 'All gates passed.'; log: $log"; }
    # The suite may have run on GitHub for minutes: what it passed must be what is pushed
    { [ "$(git rev-parse HEAD)" = "$TOP" ] && git diff --quiet HEAD; } ||
        die "the stack in $INTEG changed while the gates ran; nothing pushed"
    echo "All gates passed. (log: $log)"
}

# --- h. plan / push ---------------------------------------------------------------------------------
print_plan() {
    local n
    echo
    note "Plan"
    for n in "${PRS[@]}"; do
        if [ -n "${MERGE_PR[$n]:-}" ]; then
            echo "  PR #$n  ${BRANCH[$n]}: merged as ${STACKED_SHA[$n]:0:9} (branch stays at ${HEAD_SHA[$n]:0:9})"
        else
            echo "  PR #$n  ${BRANCH[$n]}: ${HEAD_SHA[$n]:0:9} -> ${STACKED_SHA[$n]:0:9}"
        fi
    done
    echo "  main: ${MAIN_OLD:0:9} -> ${TOP:0:9}"
}

push_all() {
    local n now rb
    git fetch -q origin
    [ "$(git rev-parse origin/main)" = "$MAIN_OLD" ] || die "origin/main moved since the stack was built; rerun"
    for n in "${PRS[@]}"; do
        now="$(git ls-remote origin "refs/pull/$n/head" | cut -f1)"
        [ "$now" = "${HEAD_SHA[$n]}" ] || die "PR #$n head moved since the stack was built; rerun"
        rb="$(git ls-remote origin "refs/heads/${BRANCH[$n]}" | cut -f1)"
        [ "$rb" = "${HEAD_SHA[$n]}" ] || die "branch ${BRANCH[$n]} is at ${rb:-<missing>}, not the PR head; rerun"
    done
    # Two pushes, branches first. A single push that moves the branches and main together makes GitHub
    # CLOSE the PRs instead of marking them merged (seen 2026-11-10 with #907/#908/#886): it has to see each
    # PR head updated before main contains it.
    # A PR landed as a merge keeps its branch: main will contain its head, which is what marks it merged.
    local args=(--atomic origin) pushed=0
    for n in "${PRS[@]}"; do
        [ -z "${MERGE_PR[$n]:-}" ] || continue
        args+=("--force-with-lease=refs/heads/${BRANCH[$n]}:${HEAD_SHA[$n]}")
        pushed=1
    done
    for n in "${PRS[@]}"; do
        [ -z "${MERGE_PR[$n]:-}" ] || continue
        args+=("${STACKED_SHA[$n]}:refs/heads/${BRANCH[$n]}")
    done
    # A stacked PR targets the branch below it, which main's push never fills, so GitHub would leave it open; and
    # once main holds its commits GitHub refuses to retarget it ("no new commits"). Retarget it now, while it can.
    for n in "${PRS[@]}"; do
        [ -n "${PARENT[$n]:-}" ] || continue
        gh pr edit "$n" --base main >/dev/null || die "could not retarget stacked PR #$n to main; nothing pushed"
        echo "  PR #$n retargeted to main"
    done
    if [ "$pushed" -eq 1 ]; then
        note "Pushing the PR branches (atomic)"
        git push "${args[@]}"
    fi
    note "Pushing main"
    git push origin "--force-with-lease=refs/heads/main:$MAIN_OLD" "$TOP:refs/heads/main" ||
        die "main push refused (moved?). PR branches already point at the stacked commits; rerun to land them."
    for n in "${PRS[@]}"; do
        echo "  PR #$n: $(gh pr view "$n" --json state --jq .state)"
    done
}

# After main moved, each other open PR of the same author that now conflicts with main on CHANGELOG.md alone gets main
# merged into its branch (the exit-3 path above: fast-forward push only, never forced), so it is ready for CI and the
# next landing. A PR that conflicts elsewhere, targets another base, or fails to sync is skipped with a line saying so;
# the landing itself has already succeeded, so nothing here fails the run.
sync_other_prs() {
    local line n ref oid base cross labels mstate tries landed rc out
    git -C "$INTEG" fetch -q origin || { echo "  (other PRs not synced: fetch failed)"; return 0; }
    while IFS=$'\t' read -r n ref oid base cross labels; do
        [ -n "$n" ] || continue
        for landed in "${PRS[@]}"; do [ "$landed" != "$n" ] || continue 2; done
        if [ "$base" != "main" ] || [ "$cross" != "false" ]; then continue; fi
        # Release PRs belong to release-please: never merge into or push to them
        case "$ref" in
            release-please--*) echo "  PR #$n: skipped (release-please branch $ref; release PRs are never touched)"; continue ;;
        esac
        case ",$labels" in
            *,autorelease*) echo "  PR #$n: skipped (carries an autorelease label; release PRs are never touched)"; continue ;;
        esac
        # GitHub computes mergeability lazily after main moves: give it a moment
        for tries in 1 2 3 4 5 6; do
            mstate="$(gh pr view "$n" --json mergeable --jq .mergeable 2>/dev/null)" || mstate=UNKNOWN
            [ "$mstate" != "UNKNOWN" ] && break
            sleep 5
        done
        case "$mstate" in
            CONFLICTING) ;;
            UNKNOWN) echo "  PR #$n: not synced (GitHub has not said whether it conflicts)"; continue ;;
            *) continue ;;
        esac
        # A subshell: sync_changelog_conflict ends in exit 3 (synced) or die (conflicts elsewhere, or a problem)
        rc=0
        out="$(
            HEAD_SHA[$n]="$oid" BRANCH[$n]="$ref"
            git -C "$INTEG" fetch -q origin "+pull/$n/head:refs/pr/$n" || exit 1
            sync_changelog_conflict "$n" others 2>&1
        )" || rc=$?
        if [ "$rc" -eq 3 ]; then
            echo "  $(tail -n 1 <<<"$out")"
        else
            echo "  PR #$n: not synced ($(grep -E '^FAIL: ' <<<"$out" | head -n 1 | sed 's/^FAIL: //'))"
        fi
    done < <(gh pr list --author @me --state open --json number,headRefName,headRefOid,baseRefName,isCrossRepository,labels \
        --jq '.[] | [.number,.headRefName,.headRefOid,.baseRefName,.isCrossRepository,([.labels[].name] | join(","))] | @tsv')
}

# --- main -------------------------------------------------------------------------------------------
# One job at a time in the integration worktree (gate-branch.sh takes the same lock). The clean-up trap is set only
# once the lock is held: set earlier, a run that waited and gave up would revert the holder's tree.
# shellcheck source=scripts/gates-lib.sh
. "$SCRIPT_DIR/gates-lib.sh"
# A PR already merged, or held or queued by another landing run, is refused before waiting for the lock: queued behind
# the first run it would only fail later, or land a second time.
for n in "${PRS[@]}"; do
    pr_state="$(gh pr view "$n" --json state --jq .state)" || die "could not read the state of PR #$n"
    [ "$pr_state" != "MERGED" ] || die "PR #$n is already merged; nothing to land"
    if claim="$(integ_pr_claimed "$n")"; then
        die "PR #$n is already being landed by another run: $claim"
    fi
done
for n in "${PRS[@]}"; do check_live_early "$n"; done
integ_lock_acquire "land-stack ${PRS[*]}" || die "the integration worktree stayed busy; run again once it is free"
trap 'leave_integ_clean; integ_lock_release' EXIT
setup_worktree
git -C "$INTEG" fetch -q origin
MAIN_OLD="$(git -C "$INTEG" rev-parse origin/main)"
for n in "${PRS[@]}"; do check_pr_state "$n"; done
# Fill PAST_HEADS here, in this shell: range_base runs in $(...) subshells, where a cache fill is lost
cd "$INTEG"
for n in "${PRS[@]}"; do [ -z "${PARENT[$n]:-}" ] || parent_heads "${PARENT[$n]}" >/dev/null; done
check_revert_pairs
# Again on the heads this run lands: one may have moved while the run waited for the lock
for n in "${PRS[@]}"; do check_live "$n" "$(range_base "$n")" "refs/pr/$n"; done
cd "$ROOT"
if [ "$SKIP_CI" -eq 1 ]; then
    note "SKIPPING the GitHub CI check (--skip-ci); the full gates below stand in for it"
else
    for n in "${PRS[@]}"; do check_ci "$n"; done
fi
for n in "${PRS[@]}"; do check_codex "$n"; done
stack_prs
TOP="$(git rev-parse HEAD)"
check_patch_identity
check_changelog
run_full_checks
print_plan
if [ "$PUSH" -eq 1 ]; then
    push_all
    if [ "$SYNC_OTHERS" -eq 1 ]; then
        note "Syncing your other open PRs that now conflict on CHANGELOG.md alone"
        sync_other_prs
    fi
else
    echo
    echo "Dry run complete; re-run with --push to land."
fi

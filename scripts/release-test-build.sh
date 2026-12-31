#!/usr/bin/env bash
# Serve the release-shaped (split) build to the dev loader for a live check, and undo it.
#
#   bash scripts/release-test-build.sh load [<ref>=origin/main]
#       [--companion-dir <repo> (--released | --companion-ref <ref>)] [--companion-file <name in dist/>]
#   bash scripts/release-test-build.sh restore
#   either, with: [--dry-run] [--dist <dir>] [--work <dir>]
#
# load builds <ref> in ../Toolasha-devload (under dev-load-branch.sh's lock), runs that ref's split-build.mjs
# there, and copies the result to the main checkout's dist/Toolasha-dev.user.js, keeping the dev build aside in
# dist/release-test-keep/. With --released it also builds a companion script's newest `chore: release` commit, and
# with --companion-ref the branch or commit named (its shape as released, before it is released), in a
# temporary worktree of its repo and serves that, keeping its dev copy aside first: a companion's own build may
# mirror itself into the main checkout's dist/ whatever --dist says. A companion with a `build:release-shape`
# script (released as several files) is built with that, so the code as released is what loads. Its dev copy is the one other *-dev.user.js
# in dist/; with none or several, name it with --companion-file. restore puts back what load kept, unless the
# file was rebuilt since.
set -euo pipefail

usage() {
    echo "usage: release-test-build.sh load [<ref>] [--companion-dir <repo> (--released | --companion-ref <ref>)]" >&2
    echo "                             [--companion-file <name>]" >&2
    echo "       release-test-build.sh restore        (both take --dry-run, --dist <dir>, --work <dir>)" >&2
    exit 2
}
die() { echo "[release-test] $*" >&2; exit 1; }
note() { echo "[release-test] $*"; }

cmd="${1:-}"
[ "$cmd" = load ] || [ "$cmd" = restore ] || usage
shift
ref='' companion_dir='' companion_name='' companion_ref='' released=0 dry=0 dist='' work=''
while [ $# -gt 0 ]; do
    case "$1" in
    --companion-dir) [ $# -ge 2 ] || usage; companion_dir="$2"; shift ;;
    --companion-file) [ $# -ge 2 ] || usage; companion_name="$2"; shift ;;
    --companion-ref) [ $# -ge 2 ] && [ -n "$2" ] || usage; companion_ref="$2"; shift ;;
    --released) released=1 ;;
    --dry-run) dry=1 ;;
    --dist) [ $# -ge 2 ] || usage; dist="$2"; shift ;;
    --work) [ $# -ge 2 ] || usage; work="$2"; shift ;;
    -*) usage ;;
    *) [ -z "$ref" ] || usage; ref="$1" ;;
    esac
    shift
done
ref="${ref:-origin/main}"
[ "$released" = 0 ] || [ -z "$companion_ref" ] || die "--released and --companion-ref name two builds; pass one"
[ -z "$companion_ref" ] || [ -n "$companion_dir" ] || die "--companion-ref needs --companion-dir <repo>"
[ "$released" = 0 ] || [ -n "$companion_dir" ] || die "--released needs --companion-dir <repo>"

# The main checkout, from any worktree of it
here="$(cd "$(dirname "$0")" && pwd)"
common="$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)"
root="$(dirname "$common")"
dist="${dist:-$root/dist}"
work="${work:-$root/../Toolasha-devload}"
dev="$dist/Toolasha-dev.user.js"
keep="$dist/release-test-keep"
# SPLIT_MARKER in scripts/split-build.mjs
marker='// Toolasha split release build (scripts/split-build.mjs)'

is_split() { grep -qxF -- "$marker" "$1"; }
sum_of() { sha1sum <"$1" | cut -d' ' -f1; }
version_of() { sed -n 's/^\/\/[[:space:]]*@version[[:space:]]\{1,\}\([^[:space:]]*\).*/\1/p' "$1" | sed -n 1p; }
describe() {
    [ -f "$1" ] || { echo "missing"; return; }
    local stamp
    stamp="$({ grep -aoE "buildStamp = '[^']+'" "$1" || true; } | sed -n 1p)"
    if is_split "$1"; then stamp="split release build"; fi
    echo "@version $(version_of "$1")${stamp:+, $stamp}"
}
report_loaded() {
    note "dist/Toolasha-dev.user.js: $(describe "$dev")"
    [ -z "${1:-}" ] || note "companion copy dist/$1: $(describe "$dist/$1")"
}

lock='' tmp_wt='' tmp_repo='' rollback=0 prior_record='' before_made=0
# The companion's build also writes the main checkout's dist/, whatever --dist says
mirror='' mirror_copy=''
restore_mirror() {
    [ -n "$mirror" ] || return 0
    if [ -f "$mirror_copy" ]; then mv -f "$mirror_copy" "$mirror"; else rm -f "$mirror"; fi
    mirror=''
}
cleanup() {
    local code=$?
    restore_mirror
    if [ "$rollback" = 1 ]; then
        # The companion build overwrites the served copy, so a load that stops part way puts it back
        cp "$keep/companion.before" "$dist/$companion_name"
        if [ -n "$prior_record" ]; then
            echo "$prior_record" >"$keep/companion.installed"
        else
            rm -f "$keep/companion.kept" "$keep/companion.installed" "$keep/companion.name"
        fi
        echo "[release-test] load stopped; the companion's dev copy is back as it was" >&2
    fi
    # Only this run's own snapshot: a run refused by the lock must not delete a running load's
    [ "$before_made" = 0 ] || rm -f "$keep/companion.before"
    rmdir "$keep" 2>/dev/null || true
    if [ -n "$tmp_wt" ] && [ -d "$tmp_wt" ]; then
        git -C "$tmp_repo" worktree remove --force "$tmp_wt" ||
            echo "[release-test] could not remove the temporary worktree $tmp_wt" >&2
    fi
    if [ -n "$lock" ]; then rm -f "$lock"; fi
    exit "$code"
}
trap cleanup EXIT

take_lock() {
    local file
    file="$(git -C "$work" rev-parse --absolute-git-dir)/devload-running"
    [ ! -e "$file" ] || die "dev-load-branch.sh (or this script) is already running in $work"
    touch "$file"
    lock="$file"
}

if [ "$cmd" = restore ]; then
    companion_name=''
    [ ! -f "$keep/companion.name" ] || companion_name="$(cat "$keep/companion.name")"
    if [ ! -f "$keep/toolasha.kept" ] && [ ! -f "$keep/companion.kept" ]; then
        note "nothing kept; nothing changed"
        report_loaded
        exit 0
    fi
    if [ "$dry" = 1 ]; then
        note "dry run: would put back what $keep holds:"
        ls "$keep"
        report_loaded "$companion_name"
        exit 0
    fi
    [ ! -d "$work" ] || take_lock
    if [ -f "$keep/toolasha.kept" ]; then
        if [ ! -f "$dev" ] || is_split "$dev"; then
            mv -f "$keep/toolasha.kept" "$dev"
            # The dev loader compares file times: with the old one it keeps running the release build
            touch "$dev"
            note "put the kept dev build back"
        else
            rm -f "$keep/toolasha.kept"
            note "dist/Toolasha-dev.user.js was rebuilt since load; left as it is"
        fi
    fi
    if [ -f "$keep/companion.kept" ]; then
        record="$(cat "$keep/companion.installed" 2>/dev/null || true)"
        current="$dist/$companion_name"
        if [ ! -f "$current" ] || [ "$record" = pending ] || [ "$record" = "$(sum_of "$current")" ]; then
            mv -f "$keep/companion.kept" "$current"
            touch "$current"
            note "put the companion's dev copy back"
        else
            rm -f "$keep/companion.kept"
            note "the companion's dev copy was rebuilt since load; left as it is"
        fi
        rm -f "$keep/companion.installed" "$keep/companion.name"
    fi
    report_loaded "$companion_name"
    exit 0
fi

# ---- load ----
release_sha='' repo=''
# From here on "released" means: the companion is built and served too
[ -z "$companion_ref" ] || released=1
if [ -n "$companion_dir" ] && [ "$released" = 0 ]; then
    note "--companion-dir without --released or --companion-ref builds nothing; the companion's dev copy is left as it is"
fi
if [ "$released" = 1 ]; then
    repo="$(git -C "$companion_dir" rev-parse --show-toplevel)" || die "not a git checkout: $companion_dir"
    if [ -z "$companion_name" ]; then
        found=()
        for file in "$dist"/*-dev.user.js; do
            [ -f "$file" ] && [ "$(basename "$file")" != Toolasha-dev.user.js ] && found+=("$(basename "$file")")
        done
        [ "${#found[@]}" = 1 ] ||
            die "found ${#found[@]} companion dev copies in $dist (${found[*]:-none}); name one with --companion-file"
        companion_name="${found[0]}"
    fi
    case "$companion_name" in
    */* | Toolasha-dev.user.js) die "--companion-file is the companion's file name in dist/" ;;
    esac
    [ -f "$dist/$companion_name" ] || die "no $dist/$companion_name to keep aside"
    if [ -f "$keep/companion.name" ] && [ "$(cat "$keep/companion.name")" != "$companion_name" ]; then
        die "$(cat "$keep/companion.name") is still kept from an earlier load; run restore first"
    fi
    [ "$dry" = 1 ] || git -C "$repo" fetch -q origin 2>/dev/null || note "could not fetch in $repo; using what it has"
    if [ -n "$companion_ref" ]; then
        release_sha="$(git -C "$repo" rev-parse -q --verify "$companion_ref^{commit}")" || die "no such ref in $repo: $companion_ref"
        note "companion build: $(git -C "$repo" log -1 --format='%h %s' "$release_sha"), dev copy $companion_name"
    else
        # Both, so a release commit not pushed yet counts, and so does one the local branch is behind on
        from=(HEAD)
        ! git -C "$repo" rev-parse -q --verify origin/main >/dev/null || from+=(origin/main)
        release_sha="$(git -C "$repo" log --format='%H %s' "${from[@]}" |
            awk '!found && $2 == "chore:" && $3 == "release" { print $1; found = 1 }')"
        [ -n "$release_sha" ] || die "no 'chore: release' commit on ${from[*]} in $repo"
        note "companion release: $(git -C "$repo" log -1 --format='%h %s' "$release_sha"), dev copy $companion_name"
    fi
fi

if [ "$dry" = 1 ]; then
    sha="$(git -C "$root" rev-parse --short --verify "$ref^{commit}")" || die "no such ref: $ref"
    note "dry run: would build $ref ($sha, as last fetched) in $work and serve its split build from $dev"
    report_loaded "$companion_name"
    exit 0
fi

if [ ! -d "$work" ]; then
    note "creating $work (first run; npm ci follows)"
    git -C "$root" worktree add -q --detach "$work" origin/main
fi
take_lock
[ -d "$work/node_modules" ] || (cd "$work" && npm ci --no-audit --no-fund)
git -C "$work" fetch -q origin
git -C "$work" reset -q --hard
git -C "$work" checkout -q --detach "$ref"
note "building $(git -C "$work" log --oneline -1)"
# A file left by an earlier run must not pass for this build
rm -f "$work/dist/Toolasha.user.js" "$work/dist/Toolasha-dev.user.js"
(cd "$work" && npm run -s build && node scripts/split-build.mjs >/dev/null)
built="$work/dist/Toolasha-dev.user.js"
is_split "$built" || die "split-build.mjs did not write a split build"

mkdir -p "$keep"
if [ "$released" = 1 ]; then
    current="$dist/$companion_name"
    prior_record="$(cat "$keep/companion.installed" 2>/dev/null || true)"
    cp "$current" "$keep/companion.before"
    before_made=1
    # Never keep what an earlier load installed (or half built) as "the dev copy"
    if [ -z "$prior_record" ] || { [ "$prior_record" != pending ] && [ "$prior_record" != "$(sum_of "$current")" ]; }; then
        cp "$current" "$keep/companion.kept"
    fi
    echo "$companion_name" >"$keep/companion.name"
    echo pending >"$keep/companion.installed"
    rollback=1

    tmp_repo="$repo"
    tmp_wt="$repo/.claude/worktrees/release-test-$$"
    git -C "$repo" worktree add -q --detach "$tmp_wt" "$release_sha"
    if ! [ "$dist" -ef "$root/dist" ]; then
        mirror_copy="$keep/companion.mirror"
        rm -f "$mirror_copy"
        [ ! -f "$root/dist/$companion_name" ] || cp "$root/dist/$companion_name" "$mirror_copy"
        mirror="$root/dist/$companion_name"
    fi
    # A companion released as several files has a build that puts them in one for a test like this
    if grep -q '"build:release-shape"' "$tmp_wt/package.json"; then
        (cd "$tmp_wt" && npm run -s build:release-shape)
        outputs=("$tmp_wt"/dist/release/*.release-shape.user.js)
    else
        (cd "$tmp_wt" && npm run -s build)
        outputs=("$tmp_wt"/dist/*.user.js)
    fi
    restore_mirror
    [ "${#outputs[@]}" = 1 ] && [ -f "${outputs[0]}" ] || die "expected one *.user.js in the companion's build"
    # The loader switches builds only when @version changes
    stamp="$(date -u +%Y%m%d%H%M%S)"
    sed "0,/^\/\/[[:space:]]*@version/s/^\(\/\/[[:space:]]*@version[[:space:]]\{1,\}[^[:space:]]*\)/\1.$stamp/" \
        "${outputs[0]}" >"$current"
fi

# Keep the dev build; a split build already served is not one
if [ -f "$dev" ] && ! is_split "$dev"; then
    cp "$dev" "$keep/toolasha.kept"
elif [ ! -f "$keep/toolasha.kept" ]; then
    note "there is no dev build to keep; after restore, run npm run build:dev in the main checkout"
fi
mkdir -p "$dist"
cp "$built" "$dev"
if [ "$released" = 1 ]; then
    sum_of "$dist/$companion_name" >"$keep/companion.installed"
    rollback=0
fi

if [ "$released" = 1 ]; then report_loaded "$companion_name"; else report_loaded; fi
note "reload the test tab until the loader reports $(version_of "$dev") (Toolasha.buildStamp stays undefined)"
note "afterwards: bash scripts/release-test-build.sh restore"

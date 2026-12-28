#!/usr/bin/env bash
# Record that a branch was checked in the game, which land-stack.sh --push asks for.
#
#   bash scripts/live-check.sh <pr|branch> "<what was checked, and where>" [--not-checked "<what was not>"]
#   bash scripts/live-check.sh <pr|branch> --none "<why it cannot be checked in the game>"
#   bash scripts/live-check.sh <pr|branch> --show
#
# Write it only after the last check you planned: the record is what lets the branch land. It is tied to the code a
# player loads (live_check_key in gates-lib.sh), so merging main keeps it and any later edit of that code needs a new
# one. A branch that changes only scripts, tests or docs needs none.
set -euo pipefail

usage() {
    sed -n '4,6p' "${BASH_SOURCE[0]}" | sed 's/^# *//' >&2
    exit 2
}
fail() {
    echo "[live-check] $*" >&2
    exit 1
}

target="${1:-}"
[ -n "$target" ] || usage
shift
kind=checked text="" missing="" show=0
while [ $# -gt 0 ]; do
    case "$1" in
        --show) show=1 ;;
        --none)
            kind=none
            text="${2:-}"
            shift
            ;;
        --not-checked)
            missing="${2:-}"
            [ -n "$missing" ] || usage
            shift
            ;;
        -*) usage ;;
        *)
            [ -z "$text" ] || usage
            text="$1"
            ;;
    esac
    shift || usage
done
# A bare "ok" says nothing to whoever reads the record later
[ "$show" -eq 1 ] || [ "${#text}" -ge 15 ] || fail "say what was checked and where (at least 15 characters)"

# shellcheck source=scripts/gates-lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/gates-lib.sh"

git fetch -q origin
base=origin/main
if [[ "$target" =~ ^[0-9]+$ ]]; then
    label="PR #$target"
    IFS=$'\t' read -r base_name head < <(gh pr view "$target" --repo "$(origin_repo)" --json baseRefName,headRefOid --jq '[.baseRefName,.headRefOid]|@tsv')
    [ -n "${head:-}" ] || fail "could not read $label"
    git fetch -q origin "pull/$target/head"
    base="origin/$base_name"
else
    label="$target"
    head="$(git rev-parse -q --verify "$target^{commit}" || git rev-parse -q --verify "origin/$target^{commit}")" ||
        fail "$target is neither a PR number nor a branch"
fi

if [ "$show" -eq 1 ]; then
    live_check_require "$label" "$base" "$head"
    exit
fi

key="$(live_check_key "$base" "$head")" || fail "could not work out what $label changes in the game"
if [ -z "$key" ]; then
    echo "[live-check] $label changes nothing in the game; no record needed"
    exit 0
fi
file="$(live_check_file "$key")"
mkdir -p "$(dirname "$file")"
{
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $label $head"
    if [ "$kind" = none ]; then echo "not checked in the game: $text"; else echo "checked in the game: $text"; fi
    [ -z "$missing" ] || echo "(not checked: $missing)"
} >"$file"
find "$(dirname "$file")" -type f -mtime +60 -delete 2>/dev/null || true
echo "[live-check] recorded for $label at ${head:0:9}"

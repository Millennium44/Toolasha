#!/usr/bin/env bash
# Reply on a PR review thread and resolve it, in one call.
#
#   bash scripts/pr-thread-reply.sh <pr> <comment_id> "<what changed>"
#
# <pr> is a number for a Toolasha PR, or <repo>#<number> for a PR in another of the maintainer's repos.
# <comment_id> is the review comment's database id (the "comment_id" an Auto-fix event names). The reply ends
# with the Claude Code footer the Auto-fix steps ask for. Run it only after the fix is pushed: the reply says the
# change is on the branch. Exits non-zero if the reply fails or the thread cannot be found or resolved.
set -euo pipefail

owner="Millennium44"
name="Toolasha"
pr="${1:?usage: pr-thread-reply.sh <pr> <comment_id> <body>}"
if [[ "$pr" == *"#"* ]]; then
    name="${pr%%#*}"
    pr="${pr#*#}"
fi
if [[ ! "$name" =~ ^[A-Za-z0-9._-]+$ || ! "$pr" =~ ^[0-9]+$ ]]; then
    echo "pr-thread-reply: expected <number> or <repo>#<number>, got '$1'" >&2
    exit 2
fi
repo="$owner/$name"
cid="${2:?usage: pr-thread-reply.sh <pr> <comment_id> <body>}"
text="${3:?usage: pr-thread-reply.sh <pr> <comment_id> <body>}"

footer='_🤖 Addressed by [Claude Code](https://claude.com/claude-code)_'
gh api "repos/$repo/pulls/$pr/comments/$cid/replies" -f body="$text

$footer" --jq '"replied " + (.id|tostring)'

thread=$(gh api graphql -F n="$pr" -f owner="$owner" -f name="$name" \
    -f query='query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){reviewThreads(first:100){nodes{id comments(first:1){nodes{databaseId}}}}}}}' \
    --jq ".data.repository.pullRequest.reviewThreads.nodes[] | select(.comments.nodes[0].databaseId==$cid) | .id")
if [ -z "$thread" ]; then
    echo "pr-thread-reply: no review thread starts with comment $cid on $repo#$pr" >&2
    exit 1
fi
resolved=$(gh api graphql -f t="$thread" -f query='mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}' \
    --jq .data.resolveReviewThread.thread.isResolved)
if [ "$resolved" != "true" ]; then
    echo "pr-thread-reply: thread $thread was not resolved" >&2
    exit 1
fi
echo "resolved thread on $repo#$pr"

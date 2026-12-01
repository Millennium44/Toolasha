#!/usr/bin/env bash
# Reply on a PR review thread and resolve it, in one call.
#
#   bash scripts/pr-thread-reply.sh <pr> <comment_id> "<what changed>"
#
# <comment_id> is the review comment's database id (the "comment_id" an Auto-fix event names). The reply ends
# with the Claude Code footer the Auto-fix steps ask for. Run it only after the fix is pushed: the reply says the
# change is on the branch. Exits non-zero if the reply fails or the thread cannot be found or resolved.
set -euo pipefail

repo="Millennium44/Toolasha"
pr="${1:?usage: pr-thread-reply.sh <pr> <comment_id> <body>}"
cid="${2:?usage: pr-thread-reply.sh <pr> <comment_id> <body>}"
text="${3:?usage: pr-thread-reply.sh <pr> <comment_id> <body>}"

footer='_🤖 Addressed by [Claude Code](https://claude.com/claude-code)_'
gh api "repos/$repo/pulls/$pr/comments/$cid/replies" -f body="$text

$footer" --jq '"replied " + (.id|tostring)'

thread=$(gh api graphql -F n="$pr" -f query='query($n:Int!){repository(owner:"Millennium44",name:"Toolasha"){pullRequest(number:$n){reviewThreads(first:100){nodes{id comments(first:1){nodes{databaseId}}}}}}}' \
    --jq ".data.repository.pullRequest.reviewThreads.nodes[] | select(.comments.nodes[0].databaseId==$cid) | .id")
if [ -z "$thread" ]; then
    echo "pr-thread-reply: no review thread starts with comment $cid on PR #$pr" >&2
    exit 1
fi
resolved=$(gh api graphql -f t="$thread" -f query='mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}' \
    --jq .data.resolveReviewThread.thread.isResolved)
if [ "$resolved" != "true" ]; then
    echo "pr-thread-reply: thread $thread was not resolved" >&2
    exit 1
fi
echo "resolved thread on PR #$pr"

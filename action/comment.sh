#!/usr/bin/env bash
# Keeps one comment on the pull request, updated by every run.
# Reads REPOSITORY, NUMBER, APP, ACTION, RESULT, URL, COMMIT and RUN_URL. Needs GH_TOKEN.
set -euo pipefail

# Hidden in the comment, so the next run can find it. One repository can have several apps.
export MARKER="<!-- dply:$APP -->"

if [ "$ACTION" = destroy ] && [ "$RESULT" = success ]; then
  text="The preview of **$APP** was removed."
elif [ "$ACTION" = destroy ]; then
  text="The preview of **$APP** couldn't be removed, so parts of it may still be in your AWS account. [See what happened]($RUN_URL)"
elif [ "$RESULT" = success ]; then
  text="Preview of **$APP**: $URL

Built from $COMMIT."
else
  text="The preview of **$APP** couldn't be updated to $COMMIT. [See what happened]($RUN_URL)"
fi

# Only a comment this workflow wrote. Anyone can copy the marker into theirs.
found=$(gh api --paginate "repos/$REPOSITORY/issues/$NUMBER/comments?per_page=100" \
  --jq '.[] | select(.user.login == "github-actions[bot]" and (.body | startswith(env.MARKER))) | .id')
id=${found%%$'\n'*}

body="$MARKER
$text"
if [ -n "$id" ]; then
  gh api --silent --method PATCH "repos/$REPOSITORY/issues/comments/$id" --raw-field body="$body"
elif [ "$ACTION" = deploy ] || [ "$RESULT" != success ]; then
  gh api --silent --method POST "repos/$REPOSITORY/issues/$NUMBER/comments" --raw-field body="$body"
fi

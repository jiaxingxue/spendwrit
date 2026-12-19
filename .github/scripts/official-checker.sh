#!/usr/bin/env bash
# Run the organisers' official conformance checker (check_site.mjs) against
# one or more site URLs, from cognizant-ai-labs/agentic-web at a pinned commit.
# Usage: official-checker.sh <url> [<url> ...]
# Writes a short result per URL to $GITHUB_STEP_SUMMARY; exits non-zero if any
# site does not PASS. No model key is passed, so the checker skips its one real
# model request (it says so in its report).
set -euo pipefail

# Pinned full SHA (git ls-remote https://github.com/cognizant-ai-labs/agentic-web refs/heads/main, 18 Dec 2026).
AGENTIC_WEB_SHA="b33d11b22326668f030ab7496083980b0b6fc5db"
DEST="${RUNNER_TEMP:-/tmp}/agentic-web"
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/stdout}"

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <url> [<url> ...]" >&2
  exit 2
fi

if [ ! -d "$DEST/.git" ]; then
  git init -q "$DEST"
  git -C "$DEST" remote add origin https://github.com/cognizant-ai-labs/agentic-web
  git -C "$DEST" fetch -q --depth 1 origin "$AGENTIC_WEB_SHA"
  git -C "$DEST" checkout -q --detach FETCH_HEAD
fi
actual=$(git -C "$DEST" rev-parse HEAD)
if [ "$actual" != "$AGENTIC_WEB_SHA" ]; then
  echo "checker commit mismatch: $actual" >&2
  exit 1
fi

# Google Chrome from the runner image's .deb (its AppArmor profile lets the sandbox start).
chrome="${CHROME:-}"
if [ -z "$chrome" ]; then
  chrome=$(command -v google-chrome || command -v google-chrome-stable || true)
fi

failed=0
{
  echo "### Official checker (agentic-web \`${AGENTIC_WEB_SHA:0:12}\`)"
  echo ""
} >> "$SUMMARY"
for url in "$@"; do
  log="${RUNNER_TEMP:-/tmp}/checker-$(echo "$url" | tr -c 'a-zA-Z0-9' '_').txt"
  status=0
  if [ -n "$chrome" ]; then
    node "$DEST/conformance/check_site.mjs" "$url" --chrome "$chrome" > "$log" 2>&1 || status=$?
  else
    node "$DEST/conformance/check_site.mjs" "$url" > "$log" 2>&1 || status=$?
  fi
  cat "$log"
  if [ "$status" -eq 0 ]; then
    echo "- PASS: $url" >> "$SUMMARY"
  else
    failed=1
    {
      echo "- FAIL (exit $status): $url"
      echo ""
      echo '```text'
      # shellcheck disable=SC2016 # literal backticks, not an expansion
      tail -n 40 "$log" | sed 's/```/`` `/g'
      echo '```'
    } >> "$SUMMARY"
  fi
done
exit "$failed"

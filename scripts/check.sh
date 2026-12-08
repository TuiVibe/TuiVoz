#!/usr/bin/env sh
# CI checks: JS syntax + SW cache bump when public/assets changes. Usage: scripts/check.sh [base-ref]
set -eu
fail=0
for f in $(git ls-files '*.js' '*.mjs'); do
  node --check "$f" || fail=1
done
base="${1:-}"
# Unknown base (new branch, force-push) skips the bump check.
if [ -n "$base" ] && git rev-parse -q --verify "$base^{commit}" >/dev/null && git diff --name-only "$base"...HEAD | grep -q '^public/assets/'; then
  # Forgetting the bump keeps users on stale assets (see voz-forum-deploy.md header).
  if ! git diff "$base"...HEAD -- public/sw.js | grep -q "^+const CACHE"; then
    echo "::error file=public/sw.js::public/assets changed but CACHE in public/sw.js was not bumped"
    fail=1
  fi
fi
exit $fail

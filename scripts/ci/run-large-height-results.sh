#!/usr/bin/env bash
# Thousands of altitude results (#338) on Ingenuity with the pinned hosted
# terrain: the dev server's DEV_DATA_MODE=auto points the catalog at the
# published terrain build. Writes its JSON report to
# /tmp/large-height-results/report.json.
set -euo pipefail
mkdir -p /tmp/large-height-results
export DEV_DATA_MODE=auto
url=http://127.0.0.1:5191/
npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5191 --strictPort > /tmp/large-height-results/vite.log 2>&1 &
viewer_pid=$!
trap 'kill "$viewer_pid" 2>/dev/null || true' EXIT
for _ in $(seq 1 120); do
  if curl --fail --silent "$url" >/dev/null; then break; fi
  sleep 1
done
if ! curl --fail --silent "$url" >/dev/null; then
  echo "Viewer did not start at $url; see /tmp/large-height-results/vite.log" >&2
  exit 1
fi
CHECK_REPORT=/tmp/large-height-results/report.json node scripts/check-large-height-results.mjs "$url"

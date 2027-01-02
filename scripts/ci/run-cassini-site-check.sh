#!/usr/bin/env bash
# The streamed surface-site browser check (#471) on the pinned hosted Cassini
# mission build: the dev server's DEV_DATA_MODE=auto points the catalog at that
# build, and both the viewer and the Node reference fetch only the kernels a
# bounded window around one real SPK gap needs. Writes its JSON report to
# /tmp/cassini-site-check/report.json, and the altitude check's to
# /tmp/cassini-site-check/height-report.json.
set -euo pipefail
mkdir -p /tmp/cassini-site-check
export DEV_DATA_MODE=auto
url=http://127.0.0.1:5189/
npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5189 --strictPort > /tmp/cassini-site-check/vite.log 2>&1 &
viewer_pid=$!
trap 'kill "$viewer_pid" 2>/dev/null || true' EXIT
for _ in $(seq 1 120); do
  if curl --fail --silent "$url" >/dev/null; then break; fi
  sleep 1
done
if ! curl --fail --silent "$url" >/dev/null; then
  echo "Viewer did not start at $url; see /tmp/cassini-site-check/vite.log" >&2
  exit 1
fi
status=0
CHECK_REPORT=/tmp/cassini-site-check/report.json node scripts/check-cassini-site-analysis.mjs "$url" || status=$?
# Altitude analysis (#338) on the same viewer: the answer must not depend on
# which period the playback clock has loaded.
CHECK_REPORT=/tmp/cassini-site-check/height-report.json node scripts/check-cassini-height-analysis.mjs "$url" || status=$?
exit "$status"

#!/usr/bin/env bash
# Real-viewer evidence for the Selected Body inspector (#349): starts the
# viewer and saves panel screenshots and readouts to /tmp/inspector-evidence.
set -euo pipefail

export CL_VIEWER_URL=http://127.0.0.1:5189/
npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5189 --strictPort > /tmp/inspector-evidence-vite.log 2>&1 &
viewer_pid=$!
trap 'kill "$viewer_pid" 2>/dev/null || true' EXIT

for attempt in $(seq 1 60); do
  if curl --fail --silent "$CL_VIEWER_URL" >/dev/null; then break; fi
  if [[ "$attempt" == 60 ]]; then
    echo "Viewer did not start at $CL_VIEWER_URL; see /tmp/inspector-evidence-vite.log" >&2
    exit 1
  fi
  sleep 1
done

CL_OUTPUT=/tmp/inspector-evidence node scripts/capture-inspector-evidence.mjs

#!/usr/bin/env bash
# Shared browser harness for targeted PR checks and the scheduled/manual full run.
# Usage: bash scripts/ci/run-viewer-smoke.sh stars|geographic pr|full
set -euo pipefail

suite="${1:?expected stars or geographic}"
level="${2:?expected pr or full}"
if [[ "$level" != pr && "$level" != full ]]; then
  echo "Unknown smoke level: $level" >&2
  exit 2
fi

if [[ "$suite" == stars ]]; then
  # Shader/readback is an independent WebGL fixture; no viewer server needed.
  CL_STAR_OUTPUT=/tmp/starfield-webgl npm run test:stars:webgl
elif [[ "$suite" != geographic ]]; then
  echo "Unknown smoke suite: $suite" >&2
  exit 2
fi

export DEV_DATA_MODE=local
export CL_VIEWER_URL=http://127.0.0.1:5188/
npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5188 --strictPort > /tmp/viewer-smoke-vite.log 2>&1 &
viewer_pid=$!
trap 'kill "$viewer_pid" 2>/dev/null || true' EXIT

ready=0
for attempt in $(seq 1 60); do
  if curl --fail --silent "$CL_VIEWER_URL" >/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then
  echo "Viewer did not start at $CL_VIEWER_URL; see /tmp/viewer-smoke-vite.log" >&2
  exit 1
fi

case "$suite" in
  stars)
    if [[ "$level" == pr ]]; then
      CL_STAR_SMOKE=1 CL_STAR_OUTPUT=/tmp/starfield-viewer npm run capture:stars
    else
      CL_STAR_OUTPUT=/tmp/starfield-viewer npm run capture:stars
    fi
    ;;
  geographic)
    # Loading-screen layout (#346): cheap, no downloads, shares this viewer server.
    node scripts/test-loading-layout.mjs
    if [[ "$level" == pr ]]; then
      export CL_SMOKE=1 CL_FRAMES=1
    elif [[ "${CL_GPU:-}" != hardware ]]; then
      # Full resolution and interaction coverage, but software WebGL (SwiftShader)
      # is not timed: CL_MAX_FRAME_MS gates CL_GPU=hardware only. Sampling the
      # default 60 frames per view took ~28 of the nightly job's 35 minutes.
      # Hardware runs keep the 60-frame benchmark default unless overridden.
      export CL_FRAMES="${CL_FRAMES:-3}"
    fi
    # Every named place at once, with the machine to itself: beside another browser, one
    # screenshot of it ran over Playwright's 30 seconds in 2 of 4 runs on a CI runner.
    CL_OUTPUT=/tmp/planetary-places node scripts/test-planetary-places.mjs
    # The rest in two halves side by side, on the same viewer server: one after another they
    # come close to the PR job's 20 minutes on a slow runner. Each log is printed whole.
    CL_OUTPUT=/tmp/geographic-global-smoke node scripts/test-geographic-global.mjs > /tmp/viewer-smoke-global.log 2>&1 &
    global_pid=$!
    places_status=0
    (
      set -e
      echo '::group::Place inspector/source/framing acceptance'
      CL_OUTPUT=/tmp/planetary-place-inspector node scripts/test-place-inspector.mjs
      echo '::endgroup::'
      echo '::group::Place label-motion acceptance'
      CL_OUTPUT=/tmp/planetary-places-motion node scripts/test-place-label-motion.mjs
      echo '::endgroup::'
      CL_OUTPUT=/tmp/planetary-place-targets node scripts/test-place-targets.mjs
    ) &
    places_pid=$!
    wait "$places_pid" || places_status=$?
    global_status=0
    wait "$global_pid" || global_status=$?
    echo '::group::Global geographic viewer'
    cat /tmp/viewer-smoke-global.log
    echo '::endgroup::'
    if [[ "$places_status" != 0 || "$global_status" != 0 ]]; then
      echo "Failed: places $places_status, global $global_status" >&2
      exit 1
    fi
    ;;
esac

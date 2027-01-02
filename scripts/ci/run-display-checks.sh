#!/usr/bin/env bash
# The drawing checks of the display path (#204, #205, #212, #428), in two halves: one job cannot hold them all on a slow runner.
#   run-display-checks.sh air|sun     Needs `npm run build` and Chromium. Logs and pictures go to /tmp/display-path.
set -euo pipefail
mkdir -p /tmp/display-path
# Side by side, longest first: each keeps about one core busy.
run() { local name=$1; shift; if env "$@" > "/tmp/display-path/$name.log" 2>&1; then echo "ok $name"; else echo "FAILED $name"; cat "/tmp/display-path/$name.log"; return 1; fi; }
export -f run
case "${1:-}" in
  air)
    checks=(
      'sky-irradiance node scripts/test-sky-irradiance-webgl.mjs'
      'geometry node scripts/test-atmosphere-geometry-webgl.mjs'
      'buffer-scenes CL_SECTIONS=5 node scripts/test-scene-buffer-webgl.mjs /tmp/display-path/scene-buffer-scenes'
      'buffer-colour CL_SECTIONS=1,2,3,4 node scripts/test-scene-buffer-webgl.mjs /tmp/display-path/scene-buffer-colour'
      'buffer-memory CL_SECTIONS=6,7 node scripts/test-scene-buffer-webgl.mjs /tmp/display-path/scene-buffer-memory'
      'exposure-steps CL_SECTIONS=2 node scripts/test-automatic-exposure-webgl.mjs /tmp/display-path/exposure-steps'
      'texture-budget node scripts/test-terrain-texture-budget-webgl.mjs'
      'lut-atlas node scripts/test-atmosphere-lut-atlas-webgl.mjs'
    ) ;;
  sun)
    checks=(
      'twilight node scripts/test-atmosphere-twilight-gpu.mjs'
      'display-path node scripts/test-display-path-webgl.mjs /tmp/display-path'
      'exposure-worlds CL_SECTIONS=1,3,4,5 node scripts/test-automatic-exposure-webgl.mjs /tmp/display-path/exposure-worlds'
      'exposure-views CL_SECTIONS=6,7 node scripts/test-automatic-exposure-webgl.mjs /tmp/display-path/exposure-views'
      'stars-air CL_SECTIONS=1,2,5 node scripts/test-star-visibility-webgl.mjs /tmp/display-path/stars-air'
      'stars-night CL_SECTIONS=3,4,6 node scripts/test-star-visibility-webgl.mjs /tmp/display-path/stars-night'
      'stars-narrow CL_SECTIONS=7,8 node scripts/test-star-visibility-webgl.mjs /tmp/display-path/stars-narrow'
      'exposure-craft CL_MOVES=still,approach,departure,zoom node scripts/test-exposure-motion-webgl.mjs /tmp/display-path/exposure-craft'
      'exposure-motion CL_MOVES=limb,rings,orbital-sunset,total-eclipse,partial-eclipse,annular-eclipse node scripts/test-exposure-motion-webgl.mjs /tmp/display-path/exposure-motion'
      'horizon-overlays node scripts/test-horizon-overlays-webgl.mjs /tmp/display-path/horizon-overlays'
      'sun-viewer node scripts/test-sun-viewer-gpu.mjs'
      'sun-terrain node scripts/test-sun-terrain-gpu.mjs'
      'sun node scripts/test-sun-gpu.mjs'
      'illumination node scripts/test-surface-illumination-webgl.mjs'
      'solar-shadow CL_SHADOW_QUICK=1 node scripts/test-terrain-solar-shadow-webgl.mjs'
      'site-mesh node scripts/test-site-mesh-depth-gpu.mjs /tmp/site-mesh-depth'
      'placement node scripts/test-observation-placement-gpu.mjs'
    ) ;;
  *) echo "usage: $0 air|sun" >&2; exit 2 ;;
esac
printf '%s\n' "${checks[@]}" | xargs -P 4 -I{} bash -c 'run {}'

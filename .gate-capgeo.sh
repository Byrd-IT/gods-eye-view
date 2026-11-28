#!/bin/bash
cd "$(dirname "$(readlink -f "$0")")" || exit 9
out=/tmp/capgeo-gate; mkdir -p $out
echo "head $(git rev-parse --short HEAD) dirty=$(git status --porcelain | wc -l) start $(date -Is) load $(cut -d" " -f1 /proc/loadavg)" > $out/summary
npm test > $out/test.log 2>&1; echo "test rc=$?" >> $out/summary
npm run -s build > $out/build.log 2>&1; echo "build rc=$?" >> $out/summary
echo "end $(date -Is) load $(cut -d" " -f1 /proc/loadavg)" >> $out/summary

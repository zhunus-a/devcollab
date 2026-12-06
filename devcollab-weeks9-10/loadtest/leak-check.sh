#!/bin/sh
# Memory/connection leak check: runs the same load several times against a
# server started with --expose-gc and prints live heap after a forced GC.
#
#   node --expose-gc server/index.js   (with METRICS_TOKEN set)
#   BASE=... METRICS_TOKEN=... DATABASE_URL=... sh loadtest/leak-check.sh
set -e
CYCLES=${CYCLES:-3}
gcheap() {
  curl -s -H "x-metrics-token: $METRICS_TOKEN" "$BASE/api/metrics?gc=1" |
    node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const m=JSON.parse(d);console.log('heapUsed='+m.memoryMB.heapUsed+'MB rss='+m.memoryMB.rss+'MB websockets='+m.websockets+' pool='+JSON.stringify(m.dbPool))})"
}
echo "before: $(gcheap)"
i=1
while [ "$i" -le "$CYCLES" ]; do
  USERS=${USERS:-1000} RAMP_SECONDS=${RAMP_SECONDS:-20} STEADY_SECONDS=${STEADY_SECONDS:-40} \
    THINK_MIN_MS=${THINK_MIN_MS:-200} THINK_MAX_MS=${THINK_MAX_MS:-600} \
    REPORT=${REPORT_DIR:-loadtest/results}/leak-cycle-$i.json node loadtest/run.js >/dev/null
  echo "after cycle $i: $(gcheap)"
  i=$((i + 1))
done

#!/usr/bin/env bash
# scripts/sample-memory.sh — sample the CI runner's memory every few seconds.
#
#   scripts/sample-memory.sh <out-file> [<interval-seconds, default 10>] &
#
# One line per sample: free RAM, swap and the resident size of next dev's
# server process (`next-server`, summed in case a restart briefly overlaps
# two). Read by scripts/dev-server-memory-report.mjs; runs until killed.
# Each sample is also echoed to stdout as `memory: …`, so the figures reach
# the CI step log live — a lost runner leaves no file and no artifact behind.
# Linux only (/proc/meminfo) — it is for the GitHub runner.
set -u
out="$1"
interval="${2:-10}"
while :; do
  awk -v t="$(date -u +%H:%M:%S)" \
      -v rss="$(ps -eo rss=,args= | awk '$2 ~ /^next-server/ { s += $1 } END { print s + 0 }')" '
    /^MemTotal:/  { total = $2 }
    /^MemAvailable:/ { avail = $2 }
    /^SwapTotal:/ { swapt = $2 }
    /^SwapFree:/  { swapf = $2 }
    END { printf "t=%s mem_total_kb=%d mem_avail_kb=%d swap_total_kb=%d swap_free_kb=%d next_rss_kb=%d\n", t, total, avail, swapt, swapf, rss }
  ' /proc/meminfo | tee -a "$out" | sed 's/^/memory: /'
  sleep "$interval"
done

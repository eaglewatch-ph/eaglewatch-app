#!/usr/bin/env bash
# Start the local Supabase stack in CI, surviving a host-port collision.
#
# The stack binds fixed host ports 55320-55329 (supabase/config.toml). On Linux
# those sit inside the ephemeral range (32768-60999), and `supabase start` pulls
# ~20 images in parallel, so an outgoing connection can be handed one of them as
# its local port. The start then dies within a minute with
# "failed to bind host port ...: address already in use", which GitHub counts as
# a failed check (and the merge queue drops the PR).
#
# 1. Prevention: reserve the range so the kernel never hands it to a client.
# 2. Safety net: if the start still fails with "address already in use", stop
#    the half-started stack and retry once. Any other failure is not retried.
#
# Usage: bash scripts/ci/supabase-start.sh [supabase start args...]
# (continues eaglewatch-ph/eaglewatch#3056)
set -euo pipefail

if [ "$(uname -s)" = "Linux" ]; then
  # Best-effort: never fail the job for this. Keep any range the runner already
  # reserves: the sysctl REPLACES the whole list, so write the union.
  # A failed read is not an empty list: skip the write rather than drop what is there.
  reserved="55320-55329"
  if current="$(sysctl -n net.ipv4.ip_local_reserved_ports 2>/dev/null)"; then
    if [ -n "$current" ]; then
      reserved="$current,$reserved"
    fi
    if ! sudo -n sysctl -w "net.ipv4.ip_local_reserved_ports=$reserved" >/dev/null 2>&1; then
      echo "::warning::could not reserve ports 55320-55329 (sysctl); relying on the retry"
    fi
  else
    echo "::warning::could not read the reserved ports (sysctl); not reserving, relying on the retry"
  fi
fi

log="$(mktemp)"
trap 'rm -f "$log"' EXIT

# `|| rc=$?` keeps set -e from exiting before the output has been inspected;
# pipefail makes the pipeline's status supabase's, not tee's.
rc=0
supabase start "$@" 2>&1 | tee "$log" || rc=$?
if [ "$rc" -eq 0 ]; then
  exit 0
fi

if ! grep -q "address already in use" "$log"; then
  exit "$rc"
fi

echo "::warning::supabase start hit 'address already in use'; stopping the stack and retrying once"
supabase stop --no-backup || true
sleep "${SUPABASE_START_RETRY_DELAY:-5}"
supabase start "$@"

#!/bin/sh
# Planted fixture for scripts/check-committed-pii.mjs. Every value is INVENTED.

# pii-ok: invented control value, line above
echo "0917 000 0142"

echo "0917 000 0142" # pii-ok: invented control value, same line

echo "# pii-ok: in a string" "0917 000 0142"

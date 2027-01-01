# e2e/fixtures/local-api-keys.sh
# Source right after test-env.sh. Replaces the two old-format demo keys with the new-format keys that the RUNNING local
# stack reports, so the suite runs on the new Supabase key format. Nothing key-shaped is committed here.
# A stack that is missing, is another one or cannot be read returns 1: never an empty or a left-over key.
_ew_status="$(supabase status -o json 2>/dev/null)" || { echo "local-api-keys: no local Supabase stack is running" >&2; return 1; }
_ew_url="$(printf '%s' "$_ew_status" | jq -r '.API_URL // empty')" || _ew_url=''
_ew_pub="$(printf '%s' "$_ew_status" | jq -r '.PUBLISHABLE_KEY // empty')" || _ew_pub=''
_ew_sec="$(printf '%s' "$_ew_status" | jq -r '.SECRET_KEY // empty')" || _ew_sec=''
[ -n "$_ew_url" ] && [ "$_ew_url" = "$NEXT_PUBLIC_SUPABASE_URL" ] || { echo "local-api-keys: the running stack is not the one test-env.sh names, or unreadable output" >&2; return 1; }
case "$_ew_pub" in sb_publishable_*) ;; *) echo "local-api-keys: no new-format public key reported, or unreadable output" >&2; return 1 ;; esac
case "$_ew_sec" in sb_secret_*) ;; *) echo "local-api-keys: no new-format secret key reported, or unreadable output" >&2; return 1 ;; esac
# In a GitHub Actions log the secret key is masked before anything can print it. Nowhere else is it ever printed.
if [ "${GITHUB_ACTIONS:-}" = "true" ]; then echo "::add-mask::$_ew_sec"; fi
export NEXT_PUBLIC_SUPABASE_ANON_KEY="$_ew_pub" SUPABASE_SERVICE_ROLE_KEY="$_ew_sec"
unset _ew_status _ew_url _ew_pub _ew_sec

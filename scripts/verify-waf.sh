#!/usr/bin/env bash
# verify-waf.sh — smoke-check the Vercel WAF configuration documented in
# docs/runbooks/waf.md. Run after any firewall rule change in the Vercel
# Dashboard. Outputs PASS/FAIL per check; non-zero exit on any failure.
#
# Updated 2026-05-29 to match what's actually deployed (4 of 8 originally
# planned items shipped; see runbook for which were skipped + why).

set -euo pipefail

DOMAIN="${WAF_TEST_DOMAIN:-ewiapp.eaglewatch.ph}"
BASE="https://${DOMAIN}"

PASS=0
FAIL=0
SKIP=0

# ANSI colors (skip if not a tty)
if [[ -t 1 ]]; then
  GREEN=$'\033[0;32m'
  RED=$'\033[0;31m'
  YELLOW=$'\033[0;33m'
  BOLD=$'\033[1m'
  RESET=$'\033[0m'
else
  GREEN=""
  RED=""
  YELLOW=""
  BOLD=""
  RESET=""
fi

pass() {
  printf "  %s✓ PASS%s  %s\n" "$GREEN" "$RESET" "$1"
  PASS=$((PASS + 1))
}

fail() {
  printf "  %s✗ FAIL%s  %s\n" "$RED" "$RESET" "$1"
  printf "         %s\n" "$2"
  FAIL=$((FAIL + 1))
}

skip() {
  printf "  %s⊘ SKIP%s  %s\n" "$YELLOW" "$RESET" "$1"
  SKIP=$((SKIP + 1))
}

section() {
  printf "\n%s%s%s\n" "$BOLD" "$1" "$RESET"
}

# ---------- Baseline ----------
section "Baseline (always-on)"

# HTTPS redirect
code=$(curl -sI -o /dev/null -w "%{http_code}" "http://${DOMAIN}" || echo "000")
if [[ "$code" == "30"* ]]; then
  pass "HTTP redirects to HTTPS (got $code)"
else
  fail "HTTP redirect" "expected 30x, got $code"
fi

# HSTS header
hsts=$(curl -sI "$BASE" | grep -i "^strict-transport-security:" | head -1 || true)
if [[ -n "$hsts" ]]; then
  pass "HSTS header present"
else
  fail "HSTS header" "missing 'strict-transport-security' header"
fi

# ---------- Bot Protection (currently in Logging mode) ----------
section "Bot Protection"
skip "Currently in Logging mode — bots are logged, not challenged. After flip to Challenge mode, expect 403/challenge on scrapy UA. Re-run this script then."

# ---------- Rule 2: Datacenter ASN challenge ----------
section "Rule 2 — Datacenter ASN challenge"
skip "Only meaningful from a datacenter IP (AWS/GCP/Azure/...). To verify manually, run this script from an EC2 instance and check /auth/callback returns a challenge."

# ---------- Rule 3: Suspicious UA on writes ----------
section "Rule 3 — Suspicious UA on writes"

# POST /login with curl UA — should be blocked
code=$(curl -s -o /dev/null -w "%{http_code}" -X POST -A 'curl/8.0' "${BASE}/login")
if [[ "$code" == "403" ]]; then
  pass "POST /login with curl UA returns 403"
else
  fail "Rule 3 (curl POST)" "expected 403, got $code"
fi

# POST /login with python UA — should be blocked
code=$(curl -s -o /dev/null -w "%{http_code}" -X POST -A 'python-requests/2.31' "${BASE}/login")
if [[ "$code" == "403" ]]; then
  pass "POST /login with python-requests UA returns 403"
else
  fail "Rule 3 (python POST)" "expected 403, got $code"
fi

# POST /login with wget UA — should be blocked
code=$(curl -s -o /dev/null -w "%{http_code}" -X POST -A 'Wget/1.21' "${BASE}/login")
if [[ "$code" == "403" ]]; then
  pass "POST /login with wget UA returns 403"
else
  fail "Rule 3 (wget POST)" "expected 403, got $code"
fi

# Negative test: normal browser UA must pass
code=$(curl -s -o /dev/null -w "%{http_code}" -X POST -A 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' "${BASE}/login")
if [[ "$code" != "403" ]]; then
  pass "POST /login with browser UA passes (got $code, not 403)"
else
  fail "Rule 3 false-positive" "browser UA was blocked with 403 — rule is too aggressive"
fi

# Negative test: GET with curl UA must pass (rule only blocks writes)
code=$(curl -s -o /dev/null -w "%{http_code}" -A 'curl/8.0' "${BASE}/login")
if [[ "$code" != "403" ]]; then
  pass "GET /login with curl UA passes (got $code, not 403) — reads not blocked"
else
  fail "Rule 3 false-positive on reads" "GET with curl UA was blocked — Method condition isn't working"
fi

# ---------- Summary ----------
section "Summary"
printf "  Passed: %s%d%s\n" "$GREEN" "$PASS" "$RESET"
printf "  Failed: %s%d%s\n" "$RED" "$FAIL" "$RESET"
printf "  Skipped: %s%d%s  (manual verification needed — see notes above)\n" "$YELLOW" "$SKIP" "$RESET"

if [[ "$FAIL" -gt 0 ]]; then
  exit 1
fi

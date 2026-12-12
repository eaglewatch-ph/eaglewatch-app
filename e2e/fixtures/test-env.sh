# e2e/fixtures/test-env.sh
#
# Single source of truth for the E2E environment. Source it before running
# the seed + Playwright, locally or in CI:
#
#   set -a; . e2e/fixtures/test-env.sh; set +a
#   node e2e/fixtures/seed-db.mjs
#   npx playwright test
#
# Everything here is safe to commit:
#   * The Supabase URL + anon/service keys are the WELL-KNOWN local demo keys
#     printed by `supabase start` — they are public (signed with the default
#     local JWT secret) and only work against a local stack on 127.0.0.1.
#   * The fixture IDs/emails/password describe synthetic rows in a throwaway
#     local database, never prod.
#
# The local API runs on 55321 (not the default 54321) so it can coexist with
# other local Supabase stacks — see supabase/config.toml.

# --- Local Supabase stack (ports per supabase/config.toml) ---
export NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:55321"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0"
export SUPABASE_SERVICE_ROLE_KEY="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU"
export SUPABASE_JWT_SECRET="super-secret-jwt-token-with-at-least-32-characters-long"
export CRON_SECRET="e2e-local-cron-secret"
# Lead notification recipients (no built-in fallback: lib/website-leads/recipients.ts throws without them). Synthetic.
export LEADS_INQUIRY_RECIPIENTS="leads-inquiry+synthetic@eaglewatch.test"
export LEADS_APPLICATION_RECIPIENTS="leads-application+synthetic@eaglewatch.test"
# Proposal reply-to inbox(es) + business mobile (no built-in fallback: lib/website-leads/proposal-contact.ts throws without them). Synthetic.
export PROPOSAL_REPLY_TO="proposals+synthetic@eaglewatch.test,proposals-cc+synthetic@eaglewatch.test"
export PROPOSAL_CONTACT_MOBILE="+63 900 000 0001"

# Guard Guide offline copy (#2428): saved only while the release switch is on (spec CC1).
export GUARD_GUIDE_ENABLED="true"

# --- Test auth users (seeded by seed-db.mjs with this password) ---
export E2E_TEST_PASSWORD="e2e-Test-Password-123!"
export E2E_TEST_ADMIN_EMAIL="e2e-admin@eaglewatch.test"
export E2E_TEST_SUPERVISOR_EMAIL="e2e-supervisor@eaglewatch.test"
# Security Assistant login (seeded by seed-db.mjs). OPTIONAL for the suite: store-groups.spec.ts skips its SA arm when
# E2E_TEST_SA_EMAIL is unset, and seed-db.mjs only provisions the SA when both vars below are set.
export E2E_TEST_SA_EMAIL="e2e-sa@eaglewatch.test"
# Guard logins (seeded by seed-db.mjs, each only when its EMAIL and its AUTH-user ID below are both set). OPTIONAL for the
# suite: a spec that uses one skips itself when its .auth/*.json holds no cookies (empty when the var is unset or the
# sign-in fails). TWO identities on purpose, because their specs mutate the guard they sign in as:
#   * E2E_TEST_GUARD_EMAIL        - training-gate.spec.ts (flips the guard to new_guard + an in-progress enrolment and the
#                                   global training.gate_mode). Its own employee row, NOT E2E_TEST_GUARD_ID, so the gate
#                                   spec never changes the status of the guard other specs use.
#   * E2E_TEST_ACCESS_GUARD_EMAIL - accessibility-guard-city.spec.ts (files an accessibility report, which rewrites the
#                                   guard's city). Never touched by any other spec.
export E2E_TEST_GUARD_EMAIL="e2e-guard@eaglewatch.test"
export E2E_TEST_ACCESS_GUARD_EMAIL="e2e-access-guard@eaglewatch.test"
# Two more guards for e2e/offline/*.spec.ts (offline shared-phone foundation: "guard A" and "guard B" share one phone).
# Dedicated because every other guard login is unusable there: E2E_TEST_GUARD_EMAIL is flipped to new_guard (training gate),
# E2E_TEST_ACCESS_GUARD_EMAIL has an overdue accessibility check (middleware bounces it to /accessibility/new). These two are
# seeded like the gate guard before the spec flips it: active, on_duty, FRESH last_accessibility_at, no detachment. No other
# spec signs in as them and the offline specs never write to their rows.
export E2E_TEST_OFFLINE_GUARD_A_EMAIL="e2e-offline-guard-a@eaglewatch.test"
export E2E_TEST_OFFLINE_GUARD_B_EMAIL="e2e-offline-guard-b@eaglewatch.test"
# Second SA, dedicated to e2e/sa-palette.spec.ts (the Cmd-K palette scopes to the caller's own detachments, so it needs
# detachment_supervisors rows the SA above must not have). Same roles; the spec skips when either var is unset.
export E2E_TEST_PALETTE_SA_EMAIL="e2e-palette-sa@eaglewatch.test"
export E2E_TEST_PALETTE_SA_ID="e2e00000-0000-4000-8000-00000000a004"   # the palette SA's AUTH user id (also its employee's user_id)

# --- Fixed fixture row IDs (synthetic; created by seed-db.mjs) ---
# NOTE: guard_requests.filing_supervisor_id FKs to auth.users(id), so
# E2E_TEST_SUPERVISOR_ID is the supervisor's AUTH USER id (also the supervisor
# employee's user_id). subject_guard_id FKs to employees(id), so the guard IDs
# are employees.id. The supervisor EMPLOYEE row id is internal to seed-db.mjs.
export E2E_TEST_ADMIN_USER_ID="e2e00000-0000-4000-8000-00000000a001"
export E2E_TEST_SUPERVISOR_ID="e2e00000-0000-4000-8000-00000000a002"
export E2E_TEST_SA_ID="e2e00000-0000-4000-8000-00000000a003"   # the SA's AUTH user id (also the SA employee's user_id)
export E2E_TEST_GUARD_USER_ID="e2e00000-0000-4000-8000-00000000a006"         # the gate guard's AUTH user id (also its employee's user_id)
export E2E_TEST_ACCESS_GUARD_USER_ID="e2e00000-0000-4000-8000-00000000a007"  # the accessibility guard's AUTH user id (also its employee's user_id)
export E2E_TEST_OFFLINE_GUARD_A_USER_ID="e2e00000-0000-4000-8000-00000000a008"  # offline guard A's AUTH user id (also its employee's user_id)
export E2E_TEST_OFFLINE_GUARD_B_USER_ID="e2e00000-0000-4000-8000-00000000a009"  # offline guard B's AUTH user id (also its employee's user_id)
export E2E_TEST_OFFLINE_GUARD_A_ID="e2e0e3b0-0000-4000-8000-0000000000e3"       # offline guard A (employees.id; no detachment)
export E2E_TEST_OFFLINE_GUARD_B_ID="e2e0e3b0-0000-4000-8000-0000000000e4"       # offline guard B (employees.id; no detachment)
export E2E_TEST_GATE_GUARD_ID="e2e0e3b0-0000-4000-8000-0000000000e1"         # training-gate.spec guard (employees.id; no detachment)
export E2E_TEST_ACCESS_GUARD_ID="e2e0e3b0-0000-4000-8000-0000000000e2"       # accessibility-guard-city.spec guard (employees.id; no detachment)
export E2E_TEST_GUARD_ID="e2e0e3b0-0000-4000-8000-000000000001"
export E2E_TEST_NCR_GUARD_ID="e2e0e3b0-0000-4000-8000-000000000003"
export E2E_TEST_AWOL_GUARD_ID="e2e0e3b0-0000-4000-8000-000000000004"  # dedicated guard for the AWOL-notices spec (status awol_notice_sent)
export E2E_TEST_GUARD_NAME="E2E Test Guard"
# --- Bulk-invite drive fixtures ---
# TWO DEDICATED guards, used by nothing else, because the bulk-invite spec
# asserts on exact counts and the candidate pool is shared, mutable global
# state: any spec that adds an accountless active guard (the 10 E2E-KBD-*
# movement guards do), enrols someone, or mints an invite changes it. The spec
# narrows the dialog's search box to E2E_TEST_INVITE_SEARCH so its assertions
# depend only on these two rows.
# "Ready" carries a real address; "needs email" deliberately has none — the
# drive treats sendable as a separate axis from listed (every accountless
# active guard is LISTED, that IS the needs-email worklist, but only a real
# address is SENDABLE), so one of each keeps both halves covered.
# The address must not end in @eaglewatch.com.ph — isPlaceholderEmail() strips
# that domain to null.
export E2E_TEST_INVITE_READY_GUARD_ID="e2e0e3b0-0000-4000-8000-000000000008"
export E2E_TEST_INVITE_NOEMAIL_GUARD_ID="e2e0e3b0-0000-4000-8000-000000000009"
export E2E_TEST_INVITE_SEARCH="E2E Invite Fixture"
export E2E_TEST_INVITE_EMAIL="e2e-bulk-invite@eaglewatch.test"
export E2E_TEST_DETACHMENT_ID="e2e0de70-0000-4000-8000-0000000000d1"     # province (allows Consec-DO)
export E2E_TEST_NCR_DETACHMENT_ID="e2e0de70-0000-4000-8000-0000000000d2" # NCR (blocks Consec-DO)
export E2E_TEST_AWOL_CAND_GUARD_ID="e2e0e3b0-0000-4000-8000-000000000006"     # Review candidate (unconfirmed, repeat + blank address)
export E2E_TEST_AWOL_CONFIRM_GUARD_ID="e2e0e3b0-0000-4000-8000-000000000007"  # #8 confirm candidate
export E2E_TEST_AWOL_BATCH_ID="e2e0a401-0000-4000-8000-0000000000b1"          # approved batch (same as AWOL_BATCH_ID const)

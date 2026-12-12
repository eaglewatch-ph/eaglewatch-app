// e2e/fixtures/seed-db.mjs
//
// Idempotent fixture seed for the E2E suite. Run AFTER the local Supabase
// stack is up + migrations applied (`supabase db reset` / `supabase start`),
// BEFORE Playwright. Uses the service-role key (bypasses RLS).
//
//   node e2e/fixtures/seed-db.mjs
//
// Creates, with FIXED ids (from env so specs + global-setup agree):
//   * two auth users with a known password — admin + supervisor — and their
//     profiles (admin gets super_admin+admin; supervisor gets supervisor).
//   * optionally (when E2E_TEST_SA_EMAIL + E2E_TEST_SA_ID are set) a Security
//     Assistant: auth user + profile with the roles a linked SA gets in
//     production + an employees row with employee_type 'sa' linked by user_id.
//     No store assignments: store-groups.spec.ts links this SA to its own
//     throwaway branches at run time and unlinks them afterwards.
//     With the SA, section 9 also seeds the head-SA fixtures: a McDonalds client (if absent) with one detachment owned by
//     'E2E Peer SA' (an SA with no login), a live IDOF row, one unconfirmed DTR cell, and a store with no detachment
//     carrying a pending UIR (see e2e/head-sa.spec.ts).
//   * a SECOND Security Assistant (seeded whenever E2E_TEST_PALETTE_SA_EMAIL + E2E_TEST_PALETTE_SA_ID are set, as test-env.sh always does), the
//     "palette SA" of e2e/sa-palette.spec.ts (section 10): same roles as a real SA, its OWN login/employee so the spec's
//     detachment_supervisors rows never leak into the SA above (store-groups / head-sa / sa-payroll specs rely on that
//     one having none). It supervises three 'E2E Palette …' detachments (McDonalds, Planet Sports and an ordinary
//     client, one guard each) and has an out-of-scope detachment + guard the palette must never show.
//   * optionally two GUARD logins (each when its EMAIL + auth-user ID are set): the training-gate guard
//     (E2E_TEST_GUARD_EMAIL) and the accessibility-form guard (E2E_TEST_ACCESS_GUARD_EMAIL). Each is an auth user
//     + an active guard profile + its OWN employee row (no detachment, so no roster headcount changes), because
//     both specs mutate the guard they sign in as.
//   * optionally two more GUARD logins for e2e/offline/*.spec.ts (E2E_TEST_OFFLINE_GUARD_{A,B}_*): same shape as the gate guard
//     before its spec flips it (fresh accessibility check, no detachment), so two different accounts can share one phone.
//   * an UNMANNED-POST fixture (section 11): one McDonalds detachment with an open-ended IDOF line authorizing a guard every
//     day and no DTR at all, so e2e/sprint10/swipe-to-act.spec.ts always finds a Manpower Deviation (?type=unmanned) card.
//   * a SA TERRITORY-MAP fixture (section 12): six 'E2E Terr …' McDonalds stores in Luzon and NCR with coordinates, two login-less SAs
//     with synthetic homes (one precise, one approximate), one needs-review store, plus coordinates for the palette SA's own branch and
//     home (the signed-in SA of e2e/sa-territory-map.spec.ts).
//   * a PROVINCE detachment (allows_consecutive_do = true)  + an NCR
//     detachment (allows_consecutive_do = false).
//   * a guard employee + a supervisor employee at the province detachment,
//     plus a guard at the NCR detachment (for the Consec-DO NCR spec).
//   * detachment_supervisors links so the supervisor supervises both.
//   * one guard UIR submitted by the ADMIN user, so the guard UIR list has a
//     populated state to render (see section 8).
//
// The supervisor employee's `user_id` is set to the supervisor auth user so
// findEmployeeIdForUser() (lib/auth.ts) resolves the roster scope.
//
// Safety: refuses to run unless the Supabase URL looks local / preview
// (same guard as seed.ts). Never point this at prod.

import { createClient } from '@supabase/supabase-js'
import { isLocalOrPreviewSupabaseUrl } from './local-url.mjs'
import { isMissingCreatedAtColumn, makeStampSource, withFreshCreatedAt } from '../../scripts/lib/e2e-seed-created-at.mjs'

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
const PASSWORD = process.env.E2E_TEST_PASSWORD
const ADMIN_EMAIL = process.env.E2E_TEST_ADMIN_EMAIL
const SUPERVISOR_EMAIL = process.env.E2E_TEST_SUPERVISOR_EMAIL
const SA_EMAIL = process.env.E2E_TEST_SA_EMAIL            // optional
const GATE_GUARD_EMAIL = process.env.E2E_TEST_GUARD_EMAIL              // optional; training-gate.spec.ts
const GATE_GUARD_USER_ID = process.env.E2E_TEST_GUARD_USER_ID          // optional; auth.users id
const GATE_GUARD_ID = process.env.E2E_TEST_GATE_GUARD_ID               // optional; employees.id
const ACCESS_GUARD_EMAIL = process.env.E2E_TEST_ACCESS_GUARD_EMAIL     // optional; accessibility-guard-city.spec.ts
const ACCESS_GUARD_USER_ID = process.env.E2E_TEST_ACCESS_GUARD_USER_ID // optional; auth.users id
const ACCESS_GUARD_ID = process.env.E2E_TEST_ACCESS_GUARD_ID           // optional; employees.id
// optional; e2e/offline/*.spec.ts: two guards that share one phone (EMAIL + auth-user ID + employees.id each)
const OFFLINE_GUARDS = ['A', 'B'].map((k) => ({
  key: k,
  email: process.env[`E2E_TEST_OFFLINE_GUARD_${k}_EMAIL`],
  userId: process.env[`E2E_TEST_OFFLINE_GUARD_${k}_USER_ID`],
  employeeId: process.env[`E2E_TEST_OFFLINE_GUARD_${k}_ID`],
}))
const PALETTE_SA_EMAIL = process.env.E2E_TEST_PALETTE_SA_EMAIL  // set by test-env.sh; section 10 is skipped only if unset

const GUARD_ID = process.env.E2E_TEST_GUARD_ID
const NCR_GUARD_ID = process.env.E2E_TEST_NCR_GUARD_ID
const AWOL_GUARD_ID = process.env.E2E_TEST_AWOL_GUARD_ID
const ADMIN_USER_ID = process.env.E2E_TEST_ADMIN_USER_ID
const SUPERVISOR_USER_ID = process.env.E2E_TEST_SUPERVISOR_ID // auth.users id (filing_supervisor_id FKs here)
const SA_USER_ID = process.env.E2E_TEST_SA_ID                  // optional; auth.users id of the Security Assistant
const PALETTE_SA_USER_ID = process.env.E2E_TEST_PALETTE_SA_ID  // set by test-env.sh; auth.users id of the palette SA
const DETACHMENT_ID = process.env.E2E_TEST_DETACHMENT_ID // province
const NCR_DETACHMENT_ID = process.env.E2E_TEST_NCR_DETACHMENT_ID
const GUARD_NAME = process.env.E2E_TEST_GUARD_NAME || 'E2E Test Guard'
const INVITE_EMAIL = process.env.E2E_TEST_INVITE_EMAIL || 'e2e-bulk-invite@eaglewatch.test'
const INVITE_SEARCH = process.env.E2E_TEST_INVITE_SEARCH || 'E2E Invite Fixture'
const INVITE_READY_GUARD_ID = process.env.E2E_TEST_INVITE_READY_GUARD_ID || 'e2e0e3b0-0000-4000-8000-000000000008'
const INVITE_NOEMAIL_GUARD_ID = process.env.E2E_TEST_INVITE_NOEMAIL_GUARD_ID || 'e2e0e3b0-0000-4000-8000-000000000009'

// The supervisor's employees.id (distinct from their auth user id). Internal
// to the seed — specs reference the supervisor via the auth id / their session.
const SUPERVISOR_EMPLOYEE_ID = 'e2e0e3b0-0000-4000-8000-000000000002'
// The Security Assistant's employees.id (same convention; only used when the SA is provisioned).
const SA_EMPLOYEE_ID = 'e2e0e3b0-0000-4000-8000-00000000000a'

// Head-SA fixtures (e2e/head-sa.spec.ts). Only seeded when the E2E SA is provisioned. The client is McDonalds (the
// exact clients.name the McDonalds DTR / Sound-off pages key on): store-groups.spec.ts drives Planet Sports with the
// signed-in SA, so keeping this on the other client keeps the two specs off each other's data. The spec finds every row
// below BY NAME (HEAD_SA_*), so these ids only keep re-seeds idempotent.
const HEAD_SA_CLIENT_NAME = 'McDonalds'
const HEAD_SA_CLIENT_ID = 'e2e0c11e-0000-4000-8000-0000000000c1'          // only used when no McDonalds client exists yet
const HEAD_SA_PEER_SA_ID = 'e2e0e3b0-0000-4000-8000-00000000000b'         // 'E2E Peer SA': an SA with NO login
const HEAD_SA_PEER_GUARD_ID = 'e2e0e3b0-0000-4000-8000-00000000000c'      // guard on the peer detachment
const HEAD_SA_DETACHMENT_ID = 'e2e0de70-0000-4000-8000-0000000000d3'      // the peer SA's detachment (client McDonalds)
const HEAD_SA_IDOF_ID = 'e2e0de70-0000-4000-8000-0000000000e3'            // live IDOF row: Sound-off lists only detachments with one
const HEAD_SA_DTR_ID = 'e2e0d712-0000-4000-8000-000000000001'             // one unconfirmed DTR cell (today, PHT) on the peer detachment
const HEAD_SA_STORE_ID = 'e2e05702-0000-4000-8000-000000000001'          // McDonalds store with detachment_id NULL
const HEAD_SA_UIR_ID = 'e2e0a404-0000-4000-8000-000000000002'             // UIR anchored on that store (store_id set, detachment_id NULL)

// McDo UIR Stats "What needs attention" (e2e/admin-mcdo-uir-stats.spec.ts, section 13): one McDonalds detachment whose only link to a McDo store is
// mcdo_stores.detachment_id (like every live row: guard_uirs.store_id stays NULL), three approved UIRs on it, two parked as 'uncertain' and one as 'skipped_duplicate'.
const ATTN_DET_ID = 'e2e0a77e-0000-4000-8000-000000000001'
const ATTN_MCDO_STORE_ID = 'e2e0a77e-0000-4000-8000-000000000002'
const ATTN_MCDO_STORE_NAME = 'E2E Attention McDo Store'
const ATTN_UIRS = [
  ['e2e0a77e-0000-4000-8000-000000000011', 'E2E-UIR-ATTN-1', 'uncertain'],
  ['e2e0a77e-0000-4000-8000-000000000012', 'E2E-UIR-ATTN-2', 'uncertain'],
  ['e2e0a77e-0000-4000-8000-000000000013', 'E2E-UIR-ATTN-3', 'skipped_duplicate'],
]

// Palette SA fixtures (e2e/sa-palette.spec.ts, section 10). Only seeded when the palette SA env pair is set (test-env.sh always sets it). The spec finds every
// row below BY NAME (the PALETTE_* names), so these ids only keep re-seeds idempotent.
const PALETTE_SA_EMPLOYEE_ID = 'e2e0e3b0-0000-4000-8000-0000000000f1'
const PALETTE_CLIENT_PS_ID = 'e2e0c11e-0000-4000-8000-0000000000f2'      // only used when no Planet Sports client exists yet
const PALETTE_CLIENT_PLAIN_ID = 'e2e0c11e-0000-4000-8000-0000000000f3'   // 'E2E Palette Client': an ordinary client (not McDonalds, not Planet Sports)
const PALETTE_MCDO_DET_ID = 'e2e0de70-0000-4000-8000-0000000000f1'       // in scope, client McDonalds
const PALETTE_PS_DET_ID = 'e2e0de70-0000-4000-8000-0000000000f2'         // in scope, client Planet Sports
const PALETTE_PLAIN_DET_ID = 'e2e0de70-0000-4000-8000-0000000000f3'      // in scope, ordinary client
const PALETTE_OUTSIDER_DET_ID = 'e2e0de70-0000-4000-8000-0000000000f4'   // NOT supervised by the palette SA
const PALETTE_MCDO_GUARD_ID = 'e2e0e3b0-0000-4000-8000-0000000000f2'
const PALETTE_PS_GUARD_ID = 'e2e0e3b0-0000-4000-8000-0000000000f3'
const PALETTE_PLAIN_GUARD_ID = 'e2e0e3b0-0000-4000-8000-0000000000f4'
const PALETTE_OUTSIDER_GUARD_ID = 'e2e0e3b0-0000-4000-8000-0000000000f5'
const PALETTE_MCDO_STORE_ID = 'e2e05702-0000-4000-8000-0000000000f1'    // mcdo_stores row linked to the McDonalds palette detachment (the Stores list shows it)

// Unmanned-post fixture (section 11; e2e/sprint10/swipe-to-act.spec.ts finds the card BY NAME). The detachment sits under McDonalds (a client the
// Manpower Deviation page includes); its IDOF line authorizes one day-shift guard every day with no end date and no DTR row ever exists for it,
// so every day of the page's default 7-day window is a gap whatever day the suite runs. Deleting the detachment cascades to the IDOF line
// (idof_entries_detachment_id_fkey ON DELETE CASCADE) and its unmanned_post_reviews rows.
const UNMANNED_DET_ID = 'e2e0de70-0000-4000-8000-0000000000f5'
const UNMANNED_DET_NAME = 'E2E Unmanned Post Branch'
const UNMANNED_IDOF_ID = 'e2e0de70-0000-4000-8000-0000000000e5'

// SA territory map fixtures (section 12; e2e/sa-territory-map.spec.ts). Synthetic McDonalds stores in two areas (Luzon, NCR) with
// coordinates, three SAs with synthetic homes, and one needs-review store. The signed-in SA of that spec is the palette SA: its
// one McDonalds branch (PALETTE_MCDO_DET_ID, NCR) gets coordinates and its employee gets a home, which adds NO supervisor rows to
// it (sa-palette.spec.ts counts its supervised sites). The spec finds rows BY NAME ('E2E Terr …'); ids only keep re-seeds idempotent.
const TERR_SA_LUZON_ID = 'e2e0e3b0-0000-4000-8000-0000000000a1'      // 'E2E Terr SA Luzon': no login, precise home
const TERR_SA_METRO_ID = 'e2e0e3b0-0000-4000-8000-0000000000a2'      // 'E2E Terr SA Metro': no login, approximate home
const TERR_REVIEW_EMP_ID = 'e2e0e3b0-0000-4000-8000-0000000000a3'    // NOT an SA, yet holds the SA position on the review store
const TERR_STORES = [
  // [id suffix, name, area, city, lat, lng, mcdo group, assigned employee id | null, position]
  ['b1', 'E2E Terr Luzon 1', 'Luzon', 'Tarlac City', 15.4870, 120.5970, 'NORTH', TERR_SA_LUZON_ID, 'Security Assistant'],
  ['b2', 'E2E Terr Luzon 2', 'Luzon', 'Angeles City', 15.1450, 120.5887, 'NORTH', TERR_SA_LUZON_ID, 'Security Assistant'],
  ['b3', 'E2E Terr Luzon 3', 'Luzon', 'Malolos', 14.8433, 120.8110, 'NORTH', null, null],
  ['b4', 'E2E Terr NCR 1', 'NCR', 'Makati', 14.5547, 121.0244, 'SOUTH', TERR_SA_METRO_ID, 'Security Assistant'],
  ['b5', 'E2E Terr NCR 2', 'NCR', 'Taguig', 14.5176, 121.0509, 'SOUTH', TERR_SA_METRO_ID, 'Security Assistant'],
  // Needs review, built legally: the SA position held by an employee who is not an SA (the SA-uniqueness trigger only limits 'sa' type employees).
  ['b6', 'E2E Terr Review Store', 'NCR', 'Mandaluyong', 14.5794, 121.0359, 'SOUTH', TERR_REVIEW_EMP_ID, 'Security Assistant'],
]
// Apply flow (PR C; the "Territory map - apply" describe). Applying is permanent, so it gets its OWN store and SAs, named without the
// 'E2E Terr' prefix the other tests count by: one Luzon store covered by 'E2E Transfer SA From', and a free SA ('E2E Transfer SA To', no
// store) to hand it to. The store's SA row is reset on every seed so a re-seed after an apply starts from the same state.
const APPLY_SA_FROM_ID = 'e2e0e3b0-0000-4000-8000-0000000000a4'
const APPLY_SA_TO_ID = 'e2e0e3b0-0000-4000-8000-0000000000a5'
const APPLY_STORE_SFX = 'b7'
const terrDetId = (suffix) => `e2e0de70-0000-4000-8000-0000000000${suffix}`
const terrStoreId = (suffix) => `e2e05702-0000-4000-8000-0000000000${suffix}`

// Fixed id for the persistent PENDING guard request that keeps the Sprint 10
// swipe-to-act Guard Requests smoke gate populated (see section 5c below).
const SWIPE_FIXTURE_REQUEST_ID = 'e2e0a402-0000-4000-8000-0000000000f1'

// Fixed ids for the persistent published+required training module (section 7).
// Both training dashboards fall back to an empty state until one exists.
const TRAINING_MODULE_ID = 'e2e0a403-0000-4000-8000-000000000001'
const TRAINING_LESSON_ID = 'e2e0a403-0000-4000-8000-000000000002'

// Fixed ids for the AWOL fixture (open confirmed case at notice seq 2 + an
// approved batch for the current week, so the AWOL PR3 surfaces have data).
const AWOL_CASE_ID = 'e2e0a401-0000-4000-8000-0000000000c1'
const AWOL_BATCH_ID = 'e2e0a401-0000-4000-8000-0000000000b1'

// Fixed ids for the AWOL PR4a closed-case fixture (Resolved page).
// Distinct guard + case so the existing 5 open-case tests are untouched.
const AWOL_CLOSED_GUARD_ID = 'e2e0e3b0-0000-4000-8000-000000000005'
const AWOL_CLOSED_CASE_ID  = 'e2e0a401-0000-4000-8000-0000000000c2'

// Fixed id for the guard-UIR fixture (section 8) — one UIR owned by the ADMIN
// session, so /dashboard/reports/guard/uir renders a list rather than its empty
// state and the tap-target smoke can measure both of that page's layouts.
const UIR_FIXTURE_ID = 'e2e0a404-0000-4000-8000-000000000001'

// Fixed ids for the AWOL PR4b e2e fixtures.
const AWOL_GUARD_PRIOR_CASE_ID  = 'e2e0a401-0000-4000-8000-0000000000c6' // prior closed returned case for AWOL_GUARD (profile repeat badge)
const AWOL_CAND_GUARD_ID        = process.env.E2E_TEST_AWOL_CAND_GUARD_ID
const AWOL_CAND_CASE_ID         = 'e2e0a401-0000-4000-8000-0000000000c3' // candidate's OPEN unconfirmed case
const AWOL_CAND_PRIOR_CASE_ID   = 'e2e0a401-0000-4000-8000-0000000000c4' // candidate's prior closed returned case (Review repeat badge)
const AWOL_CONFIRM_GUARD_ID     = process.env.E2E_TEST_AWOL_CONFIRM_GUARD_ID
const AWOL_CONFIRM_CASE_ID      = 'e2e0a401-0000-4000-8000-0000000000c5' // #8 confirm candidate's OPEN unconfirmed eligible case

// Monday-of-week (PHT), matching lib/awol/batch-due.ts:getMondayOfWeek — the
// batch page resolves the current week's batch by this date.
function mondayOf(date) {
  const d = new Date(date.toISOString().slice(0, 10) + 'T12:00:00Z')
  const dow = d.getUTCDay()
  d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow))
  return d.toISOString().slice(0, 10)
}

function die(msg) {
  console.error(`[seed] ${msg}`)
  process.exit(1)
}

for (const [k, v] of Object.entries({
  NEXT_PUBLIC_SUPABASE_URL: URL,
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  E2E_TEST_PASSWORD: PASSWORD,
  E2E_TEST_ADMIN_EMAIL: ADMIN_EMAIL,
  E2E_TEST_SUPERVISOR_EMAIL: SUPERVISOR_EMAIL,
  E2E_TEST_GUARD_ID: GUARD_ID,
  E2E_TEST_NCR_GUARD_ID: NCR_GUARD_ID,
  E2E_TEST_AWOL_GUARD_ID: AWOL_GUARD_ID,
  E2E_TEST_ADMIN_USER_ID: ADMIN_USER_ID,
  E2E_TEST_SUPERVISOR_ID: SUPERVISOR_USER_ID,
  E2E_TEST_DETACHMENT_ID: DETACHMENT_ID,
  E2E_TEST_NCR_DETACHMENT_ID: NCR_DETACHMENT_ID,
  E2E_TEST_AWOL_CAND_GUARD_ID: AWOL_CAND_GUARD_ID,
  E2E_TEST_AWOL_CONFIRM_GUARD_ID: AWOL_CONFIRM_GUARD_ID,
})) {
  if (!v) die(`missing env ${k}`)
}

if (!isLocalOrPreviewSupabaseUrl(URL)) {
  die(`refusing to seed against non-local URL ${URL}`)
}

const sb = createClient(URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
})

// Find an existing auth user by email (paginates listUsers).
async function findUserByEmail(email) {
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 200 })
    if (error) die(`listUsers failed: ${error.message}`)
    const hit = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase())
    if (hit) return hit
    if (data.users.length < 200) break
  }
  return null
}

// Ensure an auth user exists with the given fixed id + known password.
// GoTrue's admin createUser accepts an explicit id. If a user with this email
// already exists under a different id (e.g. a prior random-id seed), delete it
// first so the id is deterministic.
async function ensureAuthUser(id, email) {
  const existing = await findUserByEmail(email)
  if (existing) {
    if (existing.id === id) {
      await sb.auth.admin.updateUserById(id, { password: PASSWORD, email_confirm: true })
      return id
    }
    await sb.auth.admin.deleteUser(existing.id)
  }
  const { data, error } = await sb.auth.admin.createUser({
    id, email, password: PASSWORD, email_confirm: true,
  })
  if (error) die(`createUser(${email}) failed: ${error.message}`)
  return data.user.id
}

// Does `table` have a created_at column? Probed once per table (select ... limit(0) fetches no rows) and cached, so a new
// fixture table needs no list to maintain.
const createdAtColumn = new Map()
async function tableHasCreatedAt(table) {
  if (!createdAtColumn.has(table)) {
    const { error } = await sb.from(table).select('created_at').limit(0)
    if (error && !isMissingCreatedAtColumn(error)) die(`probe ${table}.created_at failed: ${error.message}`)
    createdAtColumn.set(table, !error)
  }
  return createdAtColumn.get(table)
}

// created_at is refreshed by default: a fresh CI database has created_at = insert time on every fixture row, while the
// long-lived local e2e-ci stack would keep the first-insert time and age rows out of "last 30 days" views. One fresh stamp per
// CALL (not per run) keeps separate calls in their CI insert order. A row's explicit created_at wins; pass
// { keepCreatedAt: true } to leave a fixture's stored created_at alone.
const nextCreatedAt = makeStampSource()
async function upsert(table, rows, onConflict, { keepCreatedAt = false } = {}) {
  const stamped = withFreshCreatedAt(rows, { hasCreatedAt: await tableHasCreatedAt(table), stamp: nextCreatedAt(), keepCreatedAt })
  const { error } = await sb.from(table).upsert(stamped, onConflict ? { onConflict } : undefined)
  if (error) die(`upsert ${table} failed: ${error.message}`)
}

// detachment_supervisors links, idempotent. NOT upsert: the BEFORE INSERT trigger detachment_supervisors_sa_uniqueness()
// fires with a fresh NEW.id before ON CONFLICT resolves, so re-seeding an already-linked SA raises "at most one Security
// Assistant". Insert only the (detachment_id, employee_id) pairs that are missing; existing rows are left as they are.
async function linkSupervisors(rows) {
  const { data, error } = await sb.from('detachment_supervisors').select('detachment_id, employee_id')
    .in('detachment_id', [...new Set(rows.map((r) => r.detachment_id))])
    .in('employee_id', [...new Set(rows.map((r) => r.employee_id))])
  if (error) die(`select detachment_supervisors failed: ${error.message}`)
  const have = new Set((data ?? []).map((r) => `${r.detachment_id}|${r.employee_id}`))
  const missing = rows.filter((r) => !have.has(`${r.detachment_id}|${r.employee_id}`))
  if (missing.length === 0) return
  const { error: insErr } = await sb.from('detachment_supervisors').insert(missing)
  if (insErr) die(`insert detachment_supervisors failed: ${insErr.message}`)
}

// The portal tells clients apart by clients.name, so McDonalds / Planet Sports are looked up BY NAME and only created when
// absent (clients.name is not unique; other seeds and specs reuse whichever row exists).
async function clientIdByName(name, fixedId) {
  const { data, error } = await sb.from('clients').select('id').eq('name', name).order('created_at').limit(1)
  if (error) die(`lookup client ${name} failed: ${error.message}`)
  if (data && data.length > 0) return data[0].id
  await upsert('clients', [{ id: fixedId, name }], 'id')
  return fixedId
}

async function main() {
  // 1. Auth users + profiles (fixed ids)
  const adminId = await ensureAuthUser(ADMIN_USER_ID, ADMIN_EMAIL)
  const supervisorUserId = await ensureAuthUser(SUPERVISOR_USER_ID, SUPERVISOR_EMAIL)

  // Supervisor needs a FRESH last_accessibility_at, else middleware redirects
  // every /dashboard hit to /accessibility/new (the 15-day compliance gate).
  // Admins are exempt from that gate (isAdmin short-circuit in middleware).
  const nowIso = new Date().toISOString()
  await upsert('profiles', [
    { id: adminId, email: ADMIN_EMAIL, full_name: 'E2E Admin', roles: ['super_admin', 'admin'], status: 'active' },
    { id: supervisorUserId, email: SUPERVISOR_EMAIL, full_name: 'E2E Supervisor', roles: ['supervisor'], status: 'active', last_accessibility_at: nowIso },
  ], 'id')

  // Optional Security Assistant. roles = computeRolesForEmployeeType('sa') in lib/roles.ts (the 'sa' role is what
  // requireSaOrAdmin / can_edit_store_groups read). Same fresh last_accessibility_at as the supervisor: the
  // accessibility gate applies to every non-admin.
  const saUserId = SA_EMAIL && SA_USER_ID ? await ensureAuthUser(SA_USER_ID, SA_EMAIL) : null
  if (saUserId) {
    await upsert('profiles', [
      { id: saUserId, email: SA_EMAIL, full_name: 'E2E Security Assistant', roles: ['guard', 'supervisor', 'sa'], status: 'active', last_accessibility_at: nowIso },
    ], 'id')
  }

  // Optional guard logins. A guard is gated by the 15-day accessibility rule like every non-admin:
  //   * the training-gate guard gets a FRESH last_accessibility_at, else middleware bounces every /dashboard hit to
  //     /accessibility/new and the gate (which runs after that check) is never reached;
  //   * the accessibility guard gets NULL, i.e. overdue, which is exactly the state the form exists for (and what a
  //     re-seed restores after a run filed a report). The `guard` role is what the form and the reports pages key on.
  // profiles.status 'active' also satisfies option_list_values_read_city (is_active_user()).
  const gateGuardUserId = GATE_GUARD_EMAIL && GATE_GUARD_USER_ID && GATE_GUARD_ID ? await ensureAuthUser(GATE_GUARD_USER_ID, GATE_GUARD_EMAIL) : null
  if (gateGuardUserId) {
    await upsert('profiles', [
      { id: gateGuardUserId, email: GATE_GUARD_EMAIL, full_name: 'E2E Gate Guard', roles: ['guard'], status: 'active', last_accessibility_at: nowIso },
    ], 'id')
  }
  const accessGuardUserId = ACCESS_GUARD_EMAIL && ACCESS_GUARD_USER_ID && ACCESS_GUARD_ID ? await ensureAuthUser(ACCESS_GUARD_USER_ID, ACCESS_GUARD_EMAIL) : null
  if (accessGuardUserId) {
    await upsert('profiles', [
      { id: accessGuardUserId, email: ACCESS_GUARD_EMAIL, full_name: 'E2E Access Guard', roles: ['guard'], status: 'active', last_accessibility_at: null },
    ], 'id')
  }
  // The offline-spec guards (A, B): fresh accessibility check like the gate guard, so every /dashboard page is reachable.
  const offlineGuardUserIds = {}
  for (const g of OFFLINE_GUARDS) {
    if (!(g.email && g.userId && g.employeeId)) continue
    offlineGuardUserIds[g.key] = await ensureAuthUser(g.userId, g.email)
    await upsert('profiles', [
      { id: offlineGuardUserIds[g.key], email: g.email, full_name: `E2E Offline Guard ${g.key}`, roles: ['guard'], status: 'active', last_accessibility_at: nowIso },
    ], 'id')
  }

  // 2. Detachments — province allows Consec-DO, NCR does not.
  await upsert('detachments', [
    {
      id: DETACHMENT_ID, name: 'E2E Province Detachment', area: 'Luzon',
      city: 'Calamba', status: 'operational', allows_consecutive_do: true,
      // Coordinates so the Map view has a plottable pin. rooftop = exact (solid pin).
      latitude: 14.2117, longitude: 121.1653, geocode_precision: 'rooftop',
    },
    {
      id: NCR_DETACHMENT_ID, name: 'E2E NCR Detachment', area: 'NCR',
      // single_post so the map spec can exercise the diamond pin shape + the
      // Status band filter (Operational vs Single-post). Consec-DO eligibility
      // keys on allows_consecutive_do (false), not on status — safe to flip.
      city: 'Quezon City', status: 'single_post', allows_consecutive_do: false,
      // approximate = city-centroid (hollow/dashed pin + counts toward the
      // "Unmapped / approximate" chip) so the map spec exercises both styles.
      latitude: 14.6760, longitude: 121.0437, geocode_precision: 'approximate',
    },
  ], 'id')

  // 3. Employees
  await upsert('employees', [
    {
      id: GUARD_ID, full_name: GUARD_NAME, employee_type: 'guard', status: 'on_duty',
      detachment_id: DETACHMENT_ID, guard_code: 'E2E-G-0001',
    },
    {
      id: NCR_GUARD_ID, full_name: 'E2E NCR Guard', employee_type: 'guard', status: 'on_duty',
      detachment_id: NCR_DETACHMENT_ID, guard_code: 'E2E-G-0002',
    },
    // Bulk-invite drive fixtures — DEDICATED, referenced by nothing else.
    //
    // The dialog can only SEND to a candidate with a real, non-placeholder
    // address (planBulkInvite), while LISTING every accountless active guard;
    // every other fixture employee has a NULL email, so without a row like
    // "Ready" the send path is unreachable and the button sticks at a disabled
    // "Send 0 invites". "Needs Email" is the other half of that split.
    //
    // They are dedicated rather than reusing an existing guard because the
    // candidate pool is shared mutable state — the 10 E2E-KBD-* movement
    // guards land in it too, and anything that enrols a guard or mints an
    // invite removes one. The spec searches E2E_TEST_INVITE_SEARCH to narrow
    // the dialog to exactly these two, so its counts do not depend on what the
    // rest of the suite did. Keep the shared name prefix in sync with
    // E2E_TEST_INVITE_SEARCH.
    {
      id: INVITE_READY_GUARD_ID, full_name: `${INVITE_SEARCH} Ready`, employee_type: 'guard',
      status: 'on_duty', detachment_id: DETACHMENT_ID, guard_code: 'E2E-G-0008',
      email: INVITE_EMAIL,
    },
    {
      id: INVITE_NOEMAIL_GUARD_ID, full_name: `${INVITE_SEARCH} Needs Email`, employee_type: 'guard',
      status: 'on_duty', detachment_id: DETACHMENT_ID, guard_code: 'E2E-G-0009',
      email: null,
    },
    {
      id: SUPERVISOR_EMPLOYEE_ID, full_name: 'E2E Supervisor', employee_type: 'supervisor', status: 'on_duty',
      detachment_id: DETACHMENT_ID, guard_code: 'E2E-S-0001', user_id: supervisorUserId,
    },
    // Dedicated AWOL guard — distinct name so it never collides with the
    // name-keyed roster lookups in the guard-request specs. Status is set to
    // awol_notice_sent here (no open case yet → the off-ramp trigger no-ops);
    // the open case seeded below drives employees.awol_notice_sequence via the
    // PR1 mirror trigger.
    {
      id: AWOL_GUARD_ID, full_name: 'E2E AWOL Guard', employee_type: 'guard', status: 'awol_notice_sent',
      detachment_id: DETACHMENT_ID, guard_code: 'E2E-G-0004',
    },
    // Dedicated CLOSED-case guard for the PR4a Resolved page spec. Status is
    // awol_permanent (the case was closed as permanent — terminal, no open
    // case). The awol_sync_sequence trigger will set awol_notice_sequence=0
    // on the case insert (closed_at IS NOT NULL → 0), which is correct.
    {
      id: AWOL_CLOSED_GUARD_ID, full_name: 'E2E AWOL Closed Guard', employee_type: 'guard',
      status: 'awol_permanent', detachment_id: DETACHMENT_ID, guard_code: 'E2E-G-0005',
    },
    // PR4b: Review-tab candidate with blank address (triggers the incomplete-address
    // note) and a prior closed returned case (triggers the repeat-AWOL badge "2nd AWOL").
    // No address fields set deliberately so all 4 are missing → addrIncomplete=true.
    {
      id: AWOL_CAND_GUARD_ID, full_name: 'E2E AWOL Candidate', employee_type: 'guard',
      status: 'awol_unverified', detachment_id: DETACHMENT_ID, guard_code: 'E2E-G-0006',
    },
    // PR4b: Confirm candidate for the #8 over-the-wire supervisor-notify test.
    // Also has a blank address — no address fields set.
    {
      id: AWOL_CONFIRM_GUARD_ID, full_name: 'E2E AWOL Confirm Candidate', employee_type: 'guard',
      status: 'awol_unverified', detachment_id: DETACHMENT_ID, guard_code: 'E2E-G-0007',
    },
  ], 'id')

  // 3b. The SA's employee row (no detachment: an SA is tied to stores through detachment_supervisors, and leaving the
  // province detachment's roster alone keeps the other specs' headcounts unchanged).
  if (saUserId) {
    await upsert('employees', [
      { id: SA_EMPLOYEE_ID, full_name: 'E2E Security Assistant', employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-0001', user_id: saUserId },
    ], 'id')
  }

  // 3c. The guard logins' employee rows. No detachment (like the SA) so no roster headcount or per-detachment list
  // changes. The accessibility guard carries a complete accessibility profile (every required field of the form) and a
  // starting city, so the spec only has to change the city; a re-seed puts all of it back.
  if (gateGuardUserId) {
    await upsert('employees', [
      { id: GATE_GUARD_ID, full_name: 'E2E Gate Guard', employee_type: 'guard', status: 'on_duty', guard_code: 'E2E-G-0012', user_id: gateGuardUserId },
    ], 'id')
  }
  for (const g of OFFLINE_GUARDS) {
    if (!offlineGuardUserIds[g.key]) continue
    await upsert('employees', [
      { id: g.employeeId, full_name: `E2E Offline Guard ${g.key}`, employee_type: 'guard', status: 'on_duty', guard_code: `E2E-G-001${g.key === 'A' ? 4 : 5}`, user_id: offlineGuardUserIds[g.key] },
    ], 'id')
  }
  if (accessGuardUserId) {
    await upsert('employees', [
      {
        id: ACCESS_GUARD_ID, full_name: 'E2E Access Guard', employee_type: 'guard', status: 'on_duty', guard_code: 'E2E-G-0013',
        user_id: accessGuardUserId,
        contact_number: '09000000011', civil_status: 'single', street: '1 E2E Street', barangay: 'E2E Barangay',
        city: 'Cabuyao', mode_of_transportation: 'Walking',
        travel_time_to_detachment: '30 mins', travel_time_home: '30 mins',
      },
    ], 'id')
  }

  // 4. detachment_supervisors — supervisor supervises both detachments.
  await linkSupervisors([
    { detachment_id: DETACHMENT_ID, employee_id: SUPERVISOR_EMPLOYEE_ID },
    { detachment_id: NCR_DETACHMENT_ID, employee_id: SUPERVISOR_EMPLOYEE_ID },
  ])

  // 5. Map P3: coverage-health snapshot. The map colours pins from this table.
  // Province det → green (fully manned); NCR det → red (critically short).
  await upsert('detachment_coverage_health', [
    { detachment_id: DETACHMENT_ID, authorized: 1, on_duty: 1, health: 'green' },
    { detachment_id: NCR_DETACHMENT_ID, authorized: 4, on_duty: 1, health: 'red' },
  ], 'detachment_id')

  // PHT "now" (UTC+8). Used by the demand snapshot + swipe fixture below and
  // the AWOL fixtures further down (single source so the dates agree).
  const nowPHT = new Date(Date.now() + 8 * 3600 * 1000)

  // 5b. demand_snapshots for TODAY (PHT). The guard-request DETAIL page renders
  //     DetachmentDetailsPanel, which calls getDetachmentSnapshot(detId, date)
  //     and THROWS "No demand snapshot available … on or before <date>" when no
  //     snapshot exists at-or-before the requested date — that throw breaks the
  //     detail page so the admin-approves / flag→revise specs never reach the
  //     Approve/Flag controls. The lookup is `snapshot_date <= date` (date is
  //     today or the request's start_date, which is tomorrow), so a snapshot
  //     dated TODAY satisfies both. Use a relative-to-today date so this never
  //     goes stale as the calendar advances (the prior absence was the bug).
  //     Only req_reg_gds / on_duty_count / gd_weekly_reduction are read by the
  //     panel math; every other column has a NOT NULL DEFAULT.
  const snapshotDate = nowPHT.toISOString().slice(0, 10)
  await upsert('demand_snapshots', [
    { detachment_id: DETACHMENT_ID, snapshot_date: snapshotDate, req_reg_gds: 1, on_duty_count: 1, gd_weekly_reduction: 0 },
    { detachment_id: NCR_DETACHMENT_ID, snapshot_date: snapshotDate, req_reg_gds: 4, on_duty_count: 1, gd_weekly_reduction: 0 },
  ], 'detachment_id,snapshot_date')

  // 5c. A persistent PENDING guard request so the Sprint 10 swipe-to-act smoke
  //     gate (e2e/sprint10/swipe-to-act.spec.ts) always finds at least one
  //     mobile card on the Guard Requests queue, independent of the per-test
  //     rows the guard-requests specs create + tear down. Fixed id → idempotent;
  //     a non-pending status was avoided so it renders in the default queue view.
  //     Safe against the dedicated specs: bulk-approve selects rows by explicit
  //     id ("Select row <id>") and no spec asserts a total/empty-state count, so
  //     an extra pending row is inert. start_date is relative-to-today.
  //     created_at is refreshed on every run: the queue tab and its export only
  //     list rows created in the last 30 days, and a long-lived stack would
  //     otherwise keep the first-insert timestamp and age the row out. upsert()
  //     now does this for every fixture row; the explicit value stays as the
  //     documentation of why this row needs it.
  const swipeReqTomorrow = new Date(nowPHT.getTime() + 24 * 3600 * 1000).toISOString().slice(0, 10)
  await upsert('guard_requests', [
    {
      id: SWIPE_FIXTURE_REQUEST_ID,
      request_type: 'vacation_leave', status: 'pending',
      subject_guard_id: GUARD_ID, filing_supervisor_id: supervisorUserId,
      detachment_id: DETACHMENT_ID,
      start_date: swipeReqTomorrow, end_date: swipeReqTomorrow,
      date_submitted: snapshotDate, reason: 'E2E swipe-gate fixture',
      supervisor_recommendation: 'yes',
      created_at: nowIso,
    },
  ], 'id')

  // 6. AWOL fixture for the awol-notices spec: an OPEN confirmed case at notice
  //    sequence 2 (the PR1 mirror trigger sets employees.awol_notice_sequence),
  //    two notices (1st mailed last week with a registry receipt, 2nd this week
  //    attached to an APPROVED batch so the Encode-Receipts step has a row).
  const thisMonday = mondayOf(nowPHT)
  const lastMonday = mondayOf(new Date(nowPHT.getTime() - 7 * 86400 * 1000))
  const lastDuty = new Date(nowPHT.getTime() - 20 * 86400 * 1000).toISOString().slice(0, 10)

  // ORDER MATTERS for AWOL_GUARD: the awol_sync_notice_sequence trigger fires
  // per awol_cases row (closed→0, open→current_notice_sequence; last write wins
  // for the same employee). So insert AWOL_GUARD's prior CLOSED case FIRST, then
  // the OPEN seq-2 case LAST — otherwise the closed case would reset
  // employees.awol_notice_sequence to 0 and drop the profile-header "(2nd)" pill.
  // PR4b — prior closed returned case for AWOL_GUARD (drives the "2nd AWOL"
  // repeat badge on the profile AWOL tab; priorCount >= 1).
  await upsert('awol_cases', [
    {
      id: AWOL_GUARD_PRIOR_CASE_ID, employee_id: AWOL_GUARD_ID, detachment_id: DETACHMENT_ID,
      reason: 'plain', last_duty_date: '2026-03-01', current_notice_sequence: 4,
      hold_state: 'eligible', detection_reason: 'no_show',
      confirmed_at: new Date(nowPHT.getTime() - 120 * 86400 * 1000).toISOString(),
      closed_at: new Date(nowPHT.getTime() - 100 * 86400 * 1000).toISOString(),
      outcome: 'returned',
    },
  ], 'id')
  await upsert('awol_cases', [
    {
      id: AWOL_CASE_ID, employee_id: AWOL_GUARD_ID, detachment_id: DETACHMENT_ID,
      reason: 'sick_leave', last_duty_date: lastDuty, ao_control_no: '26-05-18-001',
      current_notice_sequence: 2, hold_state: 'eligible', detection_reason: 'no_show',
      confirmed_at: new Date(nowPHT.getTime() - 14 * 86400 * 1000).toISOString(),
    },
  ], 'id')
  await upsert('awol_batches', [
    {
      id: AWOL_BATCH_ID, week_of: thisMonday, status: 'approved',
      postage_count: 1, postage_total: 77, approved_at: new Date().toISOString(),
    },
  ], 'id')
  await upsert('awol_notices', [
    { case_id: AWOL_CASE_ID, sequence: 1, date_sent: lastMonday, registry_receipt_no: 'RR-000000001PH',
      delivery_status: 'returned', returned_reason: 'RTS test',
      proof_path: `proof/${AWOL_CASE_ID}/placeholder/seed.pdf` },
    // delivery_status is explicit here too: supabase-js upserts an array as ONE
    // column set (union of all rows' keys), so once the seq-1 row sets
    // delivery_status, a row omitting it gets an explicit NULL → NOT NULL
    // violation (delivery_status is NOT NULL default 'mailed'). Keep every row
    // in this batch explicit.
    { case_id: AWOL_CASE_ID, sequence: 2, date_sent: thisMonday, awol_batch_id: AWOL_BATCH_ID, delivery_status: 'mailed' },
  ], 'case_id,sequence')

  // PR4a — closed case fixture for the Resolved page spec.
  // outcome='permanent', closed_at set (not null) → appears in the Resolved
  // table. reason has a NOT NULL DEFAULT so omitting it is fine (defaults to
  // 'plain'); hold_state + current_notice_sequence also have NOT NULL DEFAULTs.
  await upsert('awol_cases', [
    {
      id: AWOL_CLOSED_CASE_ID,
      employee_id: AWOL_CLOSED_GUARD_ID,
      detachment_id: DETACHMENT_ID,
      confirmed_at: new Date(nowPHT.getTime() - 90 * 86400 * 1000).toISOString(),
      last_duty_date: '2026-04-15',
      current_notice_sequence: 4,
      hold_state: 'eligible',
      detection_reason: 'no_show',
      closed_at: new Date(nowPHT.getTime() - 30 * 86400 * 1000).toISOString(),
      outcome: 'permanent',
    },
  ], 'id')

  // PR4b — Review candidate: one OPEN unconfirmed eligible case + one prior
  // closed returned case (drives the "2nd AWOL" repeat badge on the Review tab).
  // Candidate has a blank address (no address fields on the employee row) →
  // the "Mailing address incomplete" note renders for both eligible rows.
  await upsert('awol_cases', [
    {
      id: AWOL_CAND_CASE_ID, employee_id: AWOL_CAND_GUARD_ID, detachment_id: DETACHMENT_ID,
      reason: 'plain', last_duty_date: lastDuty, current_notice_sequence: 0,
      hold_state: 'eligible', detection_reason: 'no_show',
      confirmed_at: null, closed_at: null, outcome: null,
    },
    {
      // hold_state + detection_reason are explicit to match row A's key set:
      // this is a 2-row upsert, so a key present on one row but absent on the
      // other becomes an explicit NULL — and hold_state is NOT NULL.
      id: AWOL_CAND_PRIOR_CASE_ID, employee_id: AWOL_CAND_GUARD_ID, detachment_id: DETACHMENT_ID,
      reason: 'plain', last_duty_date: '2026-02-01', current_notice_sequence: 4,
      hold_state: 'eligible', detection_reason: 'no_show',
      confirmed_at: new Date(nowPHT.getTime() - 150 * 86400 * 1000).toISOString(),
      closed_at: new Date(nowPHT.getTime() - 130 * 86400 * 1000).toISOString(),
      outcome: 'returned',
    },
  ], 'id')

  // PR4b — #8 confirm candidate: OPEN unconfirmed eligible case. Explicitly null
  // the confirm/close fields so re-runs reset the state (CI replays from zero,
  // local re-runs need idempotency). The employees upsert above already resets
  // the guard's status to awol_unverified on every run.
  await upsert('awol_cases', [
    {
      id: AWOL_CONFIRM_CASE_ID, employee_id: AWOL_CONFIRM_GUARD_ID, detachment_id: DETACHMENT_ID,
      reason: 'plain', last_duty_date: lastDuty, current_notice_sequence: 0,
      hold_state: 'eligible', detection_reason: 'no_show',
      confirmed_at: null, closed_at: null, outcome: null,
    },
  ], 'id')

  // 7a. Clear any invite the bulk-invite spec sent on a previous run.
  //
  //     getBulkInviteCandidates() drops anyone holding a live (unconsumed,
  //     unexpired) invite, so the "Ready" fixture above would vanish from the
  //     candidate list on the second run and the dialog would fall back to
  //     "Send 0 invites" — the spec would pass once and then fail forever
  //     locally. CI replays from zero so this is a no-op there; it is purely
  //     local re-run idempotency, same intent as the explicit null-out of the
  //     AWOL confirm/close fields above.
  await sb.from('training_invites').delete()
    .in('employee_id', [INVITE_READY_GUARD_ID, INVITE_NOEMAIL_GUARD_ID])

  // 7. Training: one PUBLISHED + REQUIRED module on the default curriculum.
  //
  //    Without it `noPublishedRequiredModule()` (lib/training/dashboard-loader.ts)
  //    returns true and BOTH training dashboards render TrainingEmptyState
  //    ("No required curriculum published yet") instead of the KPI strip — the
  //    view marks every enrollee vacuously complete (required.every() over []),
  //    so an honest empty state is shown rather than a misleading 100% roster.
  //    The LMS schema migration seeds the curriculum but no module, and nothing
  //    else here seeded training data, so four training-dashboard specs failed
  //    on the same blocking assertion.
  //
  //    The curriculum id is generated by the migration (gen_random_uuid()), so
  //    it has to be looked up rather than pinned. Matching the loader's gate
  //    exactly: is_default AND active.
  const { data: defaultCurriculum } = await sb
    .from('training_curricula')
    .select('id')
    .eq('is_default', true)
    .eq('active', true)
    .limit(1)
    .maybeSingle()
  if (!defaultCurriculum) die('no default active training curriculum — did the LMS migration run?')

  await upsert('training_modules', [
    {
      id: TRAINING_MODULE_ID,
      curriculum_id: defaultCurriculum.id,
      title: 'E2E Seed — Required Module',
      description: 'Persistent fixture so the training dashboards render their populated state.',
      // position 99 keeps it out of the way of modules the training specs
      // create at position 0 and then tear down.
      position: 99,
      is_required: true,
      status: 'published',
    },
  ], 'id')

  // A published module with no lessons is not a coherent fixture (the portal
  // would render an empty module), so give it one completable guide lesson.
  await upsert('training_lessons', [
    {
      id: TRAINING_LESSON_ID,
      module_id: TRAINING_MODULE_ID,
      position: 0,
      type: 'guide',
      title: 'E2E Seed — Guide',
      guide_markdown: 'Seeded fixture lesson.',
      is_primary_modality: true,
    },
  ], 'id')

  // 8. One UIR submitted BY THE ADMIN SESSION, so /dashboard/reports/guard/uir
  //    renders its list instead of "No UIRs submitted yet."
  //
  //    The whole suite runs as the admin (storageState 'e2e/.auth/admin.json'),
  //    and that page filters on `submitted_by = <the signed-in user>` — so with
  //    nothing seeded it has always rendered an empty Card. The tap-target
  //    smoke has therefore been measuring that empty Card and reporting a clean
  //    route, which is the "guard that matches nothing is green" failure mode in
  //    list form: the route's table view has NEVER been measured, in either the
  //    card or the table layout. `submitted_by` is the only column that decides
  //    this, hence adminId rather than the guard's own user.
  //
  //    `uir_ref` is pinned rather than left to generate_uir_ref(): the trigger
  //    is BEFORE INSERT WHEN (uir_ref IS NULL), so pinning it keeps the row
  //    byte-identical across re-seeds and keeps the fixture off the shared
  //    reference sequence.
  await upsert('guard_uirs', [
    {
      id: UIR_FIXTURE_ID,
      guard_id: GUARD_ID,
      submitted_by: adminId,
      detachment_id: DETACHMENT_ID,
      uir_ref: 'E2E-UIR-0001',
      review_status: 'pending',
      risk_category: 'green',
      incident_type: 'Other',
      // Noon PHT on a fixed day — a date-only render is the same calendar day
      // in any host zone (lib/datetime/pht.ts).
      incident_date: '2026-01-15T04:00:00.000Z',
      description: 'Seeded fixture so the guard UIR list renders its populated state.',
      what_text: 'Seeded fixture incident.',
    },
  ], 'id')

  // 9. Head SA (e2e/head-sa.spec.ts): a client the E2E SA is NOT assigned to, whose only detachment belongs to a peer SA.
  //    The E2E SA is made head of this client at run time, through the real Admin > Clients UI.
  //    Gated on the same env as the SA itself (the spec needs the signed-in SA).
  if (saUserId) {
    // A grant left behind by a killed earlier run would make the "before the grant" steps fail.
    const { data: staleClient } = await sb.from('clients').select('id').eq('name', HEAD_SA_CLIENT_NAME).maybeSingle()
    if (staleClient) {
      const { error } = await sb.from('sa_client_heads').delete().eq('client_id', staleClient.id).eq('employee_id', SA_EMPLOYEE_ID)
      if (error) die(`clear stale head grant failed: ${error.message}`)
    }
    let headClientId = staleClient?.id
    if (!headClientId) {
      await upsert('clients', [{ id: HEAD_SA_CLIENT_ID, name: HEAD_SA_CLIENT_NAME }], 'id')
      headClientId = HEAD_SA_CLIENT_ID
    }

    await upsert('detachments', [
      { id: HEAD_SA_DETACHMENT_ID, name: 'E2E HeadSA Peer Branch', area: 'NCR', city: 'Manila', status: 'operational', client_id: headClientId },
    ], 'id')

    await upsert('employees', [
      { id: HEAD_SA_PEER_SA_ID, full_name: 'E2E Peer SA', employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-0002' },
      { id: HEAD_SA_PEER_GUARD_ID, full_name: 'E2E HeadSA Peer Guard', employee_type: 'guard', status: 'on_duty',
        detachment_id: HEAD_SA_DETACHMENT_ID, guard_code: 'E2E-G-0010' },
    ], 'id')

    // The peer SA owns the detachment. Write detachment_supervisors only: sa_store_assignments is mirrored from it by trigger.
    await linkSupervisors([
      { detachment_id: HEAD_SA_DETACHMENT_ID, employee_id: HEAD_SA_PEER_SA_ID, position: 'Security Assistant' },
    ])

    // A live requirement every day (same shape as store-groups-seed's idofRow) so the Sound-off page lists the branch.
    await upsert('idof_entries', [
      {
        id: HEAD_SA_IDOF_ID, detachment_id: HEAD_SA_DETACHMENT_ID, post_assignment: 'E2E', request_type: 'increase', shift: 'day',
        post_type: 'permanent', start_date: '2026-01-01', end_date: null, hours_per_day: 12, photo_urls: [],
        mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1, sun_ds_count: 1,
        mon_count: 1, tue_count: 1, wed_count: 1, thu_count: 1, fri_count: 1, sat_count: 1, sun_count: 1,
      },
    ], 'id')

    // One UNCONFIRMED DTR cell for today (PHT), so the DTR grid has a cell to confirm. Dated today so it always falls in the
    // current half-month period the page opens on; head-sa.spec.ts re-dates it to the run day too, so a DB seeded earlier
    // does not go stale. The spec's confirm step writes confirmed_*; null them again on every re-seed.
    await upsert('dtr_entries', [
      {
        id: HEAD_SA_DTR_ID, guard_id: HEAD_SA_PEER_GUARD_ID, detachment_id: HEAD_SA_DETACHMENT_ID,
        work_date: nowPHT.toISOString().slice(0, 10), status: 'present', shift: 'DS', source: 'soundoff',
        hours_rendered: 8, hours_worked: 8, confirmed_at: null, confirmed_by: null,
      },
    ], 'id')

    // A store of the client with NO detachment (like every Planet Sports store), and a UIR anchored on it: store_id set,
    // detachment_id NULL. guard_uirs.client_id is derived from the store by trigger.
    await upsert('stores', [
      { id: HEAD_SA_STORE_ID, name: 'E2E HeadSA Peer Store', area: 'NCR', client_id: headClientId, detachment_id: null },
    ], 'id')
    await upsert('guard_uirs', [
      {
        id: HEAD_SA_UIR_ID,
        guard_id: HEAD_SA_PEER_GUARD_ID,
        submitted_by: adminId,
        store_id: HEAD_SA_STORE_ID,
        detachment_id: null,
        uir_ref: 'E2E-UIR-HEADSA',
        review_status: 'pending',
        risk_category: 'green',
        incident_type: 'Other',
        incident_date: '2026-01-15T04:00:00.000Z',
        description: 'Seeded fixture: a UIR filed against a store with no detachment (head-SA spec).',
        what_text: 'Seeded fixture incident.',
      },
    ], 'id')
  }

  // 10. Palette SA (e2e/sa-palette.spec.ts): a second, dedicated Security Assistant whose Cmd-K palette searches only its OWN
  //     detachments. Not the SA above: that one deliberately has no detachment_supervisors rows (store-groups.spec.ts links it to
  //     its own throwaway stores at run time, head-sa.spec.ts relies on it NOT owning McDonalds branches).
  //     Gated on its own env pair (test-env.sh always sets it); without it nothing is seeded and sa-palette.spec.ts fails with a "re-run seed-db.mjs" message.
  const paletteSaUserId = PALETTE_SA_EMAIL && PALETTE_SA_USER_ID ? await ensureAuthUser(PALETTE_SA_USER_ID, PALETTE_SA_EMAIL) : null
  if (paletteSaUserId) {
    await upsert('profiles', [
      { id: paletteSaUserId, email: PALETTE_SA_EMAIL, full_name: 'E2E Palette SA', roles: ['guard', 'supervisor', 'sa'], status: 'active', last_accessibility_at: nowIso },
    ], 'id')

    const mcdoClientId = await clientIdByName(HEAD_SA_CLIENT_NAME, HEAD_SA_CLIENT_ID)
    const psClientId = await clientIdByName('Planet Sports', PALETTE_CLIENT_PS_ID)
    const plainClientId = await clientIdByName('E2E Palette Client', PALETTE_CLIENT_PLAIN_ID)

    await upsert('detachments', [
      { id: PALETTE_MCDO_DET_ID, name: 'E2E Palette McDo Branch', area: 'NCR', city: 'Pasig', status: 'operational', client_id: mcdoClientId },
      { id: PALETTE_PS_DET_ID, name: 'E2E Palette PS Branch', area: 'NCR', city: 'Pasig', status: 'operational', client_id: psClientId },
      { id: PALETTE_PLAIN_DET_ID, name: 'E2E Palette Plain Post', area: 'NCR', city: 'Pasig', status: 'operational', client_id: plainClientId },
      { id: PALETTE_OUTSIDER_DET_ID, name: 'E2E Palette Outsider Post', area: 'NCR', city: 'Pasig', status: 'operational', client_id: plainClientId },
    ], 'id')

    await upsert('employees', [
      { id: PALETTE_SA_EMPLOYEE_ID, full_name: 'E2E Palette SA', employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-0003', user_id: paletteSaUserId },
      { id: PALETTE_MCDO_GUARD_ID, full_name: 'E2E Palette Guard One', employee_type: 'guard', status: 'on_duty', detachment_id: PALETTE_MCDO_DET_ID, guard_code: 'E2E-PAL-0001' },
      { id: PALETTE_PS_GUARD_ID, full_name: 'E2E Palette Guard Two', employee_type: 'guard', status: 'on_duty', detachment_id: PALETTE_PS_DET_ID, guard_code: 'E2E-PAL-0002' },
      { id: PALETTE_PLAIN_GUARD_ID, full_name: 'E2E Palette Guard Three', employee_type: 'guard', status: 'on_duty', detachment_id: PALETTE_PLAIN_DET_ID, guard_code: 'E2E-PAL-0003' },
      { id: PALETTE_OUTSIDER_GUARD_ID, full_name: 'E2E Palette Outsider Guard', employee_type: 'guard', status: 'on_duty', detachment_id: PALETTE_OUTSIDER_DET_ID, guard_code: 'E2E-PAL-0004' },
    ], 'id')

    // The palette SA supervises the first three (never the outsider). Write detachment_supervisors only: sa_store_assignments is
    // mirrored from it by trigger.
    await linkSupervisors([
      { detachment_id: PALETTE_MCDO_DET_ID, employee_id: PALETTE_SA_EMPLOYEE_ID, position: 'Security Assistant' },
      { detachment_id: PALETTE_PS_DET_ID, employee_id: PALETTE_SA_EMPLOYEE_ID, position: 'Security Assistant' },
      { detachment_id: PALETTE_PLAIN_DET_ID, employee_id: PALETTE_SA_EMPLOYEE_ID, position: 'Security Assistant' },
    ])

    // The McDonalds Stores list is mcdo_stores (not stores): link one active row to the McDonalds palette detachment so the
    // pre-filtered list ("Stores?q=<site name>") has a row to show (it matches the linked detachment's name).
    await upsert('mcdo_stores', [
      { id: PALETTE_MCDO_STORE_ID, store_code: 'E2E-PAL-1', store_name: 'E2E Palette McDo Store', region: 'NCR', agency: 'Eaglewatch', detachment_id: PALETTE_MCDO_DET_ID, closed_at: null },
    ], 'id')
  }

  // 11. Unmanned post (e2e/sprint10/swipe-to-act.spec.ts): a McDonalds detachment whose IDOF line authorizes one day-shift guard every day
  //     (start_date in the past, no end_date) and which has no DTR rows, so the Manpower Deviation page materializes a pending unmanned-post
  //     row for each day of its window. Not gated on any login: the spec runs as the default admin. IDOF is dated by the wide-open range,
  //     not by "yesterday", so no date arithmetic (and no UTC/PHT slip) is involved and a long-lived DB never goes stale.
  const unmannedClientId = await clientIdByName(HEAD_SA_CLIENT_NAME, HEAD_SA_CLIENT_ID)
  await upsert('detachments', [
    { id: UNMANNED_DET_ID, name: UNMANNED_DET_NAME, area: 'NCR', city: 'Pasig', status: 'operational', client_id: unmannedClientId },
  ], 'id')
  await upsert('idof_entries', [
    {
      id: UNMANNED_IDOF_ID, detachment_id: UNMANNED_DET_ID, post_assignment: 'E2E', request_type: 'increase', shift: 'day',
      post_type: 'permanent', start_date: '2026-01-01', end_date: null, hours_per_day: 12, photo_urls: [],
      mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1, sun_ds_count: 1,
      mon_count: 1, tue_count: 1, wed_count: 1, thu_count: 1, fri_count: 1, sat_count: 1, sun_count: 1,
    },
  ], 'id')
  // A review someone decided on an earlier run stays decided (rows are never re-opened by the page), so put every row of the fixture back
  // to pending: the card the spec asserts is a PENDING one.
  {
    const { error } = await sb.from('unmanned_post_reviews')
      .update({ review_status: 'pending', reviewed_at: null, reviewer_id: null, reviewer_notes: null, audited_at: null, audit_notes: null, audited_by_user_id: null })
      .eq('detachment_id', UNMANNED_DET_ID)
    if (error) die(`reset unmanned_post_reviews failed: ${error.message}`)
  }

  // 12. SA territory map (e2e/sa-territory-map.spec.ts). All McDonalds, status operational, every store linked to an open mcdo_stores row.
  //     Supervisor rows go through linkSupervisors (the SA-uniqueness trigger rejects a re-insert of an already-linked SA).
  const terrClientId = await clientIdByName(HEAD_SA_CLIENT_NAME, HEAD_SA_CLIENT_ID)
  await upsert('detachments', TERR_STORES.map(([sfx, name, area, city, latitude, longitude]) => ({
    id: terrDetId(sfx), name, area, city, status: 'operational', client_id: terrClientId,
    latitude, longitude, geocode_precision: 'rooftop',
  })), 'id')
  await upsert('employees', [
    { id: TERR_SA_LUZON_ID, full_name: 'E2E Terr SA Luzon', employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-0011',
      latitude: 15.4755, longitude: 120.5963, geocode_precision: 'rooftop' },
    { id: TERR_SA_METRO_ID, full_name: 'E2E Terr SA Metro', employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-0012',
      latitude: 14.6091, longitude: 121.0223, geocode_precision: 'approximate' },
    { id: TERR_REVIEW_EMP_ID, full_name: 'E2E Terr Review Supervisor', employee_type: 'supervisor', status: 'on_duty', guard_code: 'E2E-TS-0001' },
  ], 'id')
  await upsert('mcdo_stores', TERR_STORES.map(([sfx, name, , , , , group]) => ({
    id: terrStoreId(sfx), store_code: `E2E-TERR-${sfx.toUpperCase()}`, store_name: name, region: group, agency: 'Eaglewatch',
    detachment_id: terrDetId(sfx), closed_at: null,
  })), 'id')
  await linkSupervisors(TERR_STORES.filter((r) => r[7]).map((r) => ({ detachment_id: terrDetId(r[0]), employee_id: r[7], position: r[8] })))
  {
    const detId = terrDetId(APPLY_STORE_SFX)
    await upsert('detachments', [{
      id: detId, name: 'E2E Apply Store', area: 'Luzon', city: 'Store 104', status: 'operational', client_id: terrClientId,
      latitude: 15.0286, longitude: 120.6898, geocode_precision: 'rooftop',
    }], 'id')
    await upsert('employees', [
      { id: APPLY_SA_FROM_ID, full_name: 'E2E Transfer SA From', employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-0021',
        latitude: 15.0801, longitude: 120.6203, geocode_precision: 'rooftop' },
      { id: APPLY_SA_TO_ID, full_name: 'E2E Transfer SA To', employee_type: 'sa', status: 'on_duty', guard_code: 'E2E-SA-0022',
        latitude: 14.9972, longitude: 120.8601, geocode_precision: 'rooftop' },
    ], 'id')
    await upsert('mcdo_stores', [{
      id: terrStoreId(APPLY_STORE_SFX), store_code: 'E2E-APPLY-B7', store_name: 'E2E Apply Store', region: 'NORTH', agency: 'Eaglewatch',
      detachment_id: detId, closed_at: null,
    }], 'id')
    // Back to the starting cover whatever an earlier run applied (SA-position rows only; no other position is on this store).
    const del = await sb.from('detachment_supervisors').delete().eq('detachment_id', detId).eq('position', 'Security Assistant')
    if (del.error) die(`reset apply-store supervisors failed: ${del.error.message}`)
    await linkSupervisors([{ detachment_id: detId, employee_id: APPLY_SA_FROM_ID, position: 'Security Assistant' }])
  }
  if (paletteSaUserId) {
    // The palette SA's one McDonalds branch (NCR) becomes a mapped store with an own home pin; no supervisor row is added or changed.
    const det = await sb.from('detachments').update({ latitude: 14.5764, longitude: 121.0851, geocode_precision: 'rooftop' }).eq('id', PALETTE_MCDO_DET_ID)
    if (det.error) die(`geocode palette McDo detachment failed: ${det.error.message}`)
    const emp = await sb.from('employees').update({ latitude: 14.6360, longitude: 121.0430, geocode_precision: 'rooftop' }).eq('id', PALETTE_SA_EMPLOYEE_ID)
    if (emp.error) die(`geocode palette SA home failed: ${emp.error.message}`)
  }

  // 13. McDo UIR Stats attention lists (e2e/admin-mcdo-uir-stats.spec.ts). The send rows are written through the same service-role RPCs the app uses
  //     (service_role has no direct write on uir_mcdo_sends): mcdo_apply_state_rules creates the 'received' row for an approved UIR of the given
  //     client (passing the client keeps this independent of the singleton settings), mcdo_transition parks it. A re-seed moves a row an earlier
  //     run changed back to the parked state; a row in a locked state (sent, duplicate, uncertain) is left as it is.
  {
    const attnClientId = await clientIdByName(HEAD_SA_CLIENT_NAME, HEAD_SA_CLIENT_ID)
    await upsert('detachments', [
      { id: ATTN_DET_ID, name: 'E2E Attention McDo Branch', area: 'NCR', city: 'Pasig', status: 'operational', client_id: attnClientId },
    ], 'id')
    await upsert('mcdo_stores', [
      { id: ATTN_MCDO_STORE_ID, store_code: 'E2E-ATTN-1', store_name: ATTN_MCDO_STORE_NAME, region: 'NCR', agency: 'Eaglewatch', detachment_id: ATTN_DET_ID, closed_at: null },
    ], 'id')
    await upsert('guard_uirs', ATTN_UIRS.map(([id, ref]) => ({
      id, guard_id: GUARD_ID, submitted_by: adminId, detachment_id: ATTN_DET_ID, store_id: null, uir_ref: ref,
      review_status: 'approved', risk_category: 'green', incident_type: 'Other', incident_date: '2026-01-15T04:00:00.000Z',
      description: 'Seeded fixture for the McDo attention lists.', what_text: 'Seeded fixture incident.',
    })), 'id')
    for (const [id, , parkedState] of ATTN_UIRS) {
      const made = await sb.rpc('mcdo_apply_state_rules', { p_uir: id, p_source: 'trigger', p_sent_changed: true, p_type_changed: false, p_force: false, p_client: attnClientId })
      if (made.error) die(`seed mcdo send row failed: ${made.error.message}`)
      const moved = await sb.rpc('mcdo_transition', {
        p_uir: id, p_expected_state: null, p_expected_input_rev: null, p_to: parkedState, p_patch: {}, p_actor: adminId, p_source: 'admin', p_reason: 'e2e seed',
      })
      if (moved.error) die(`seed mcdo send state failed: ${moved.error.message}`)
    }
  }

  console.log('[seed] done:', {
    adminId, supervisorUserId, SUPERVISOR_EMPLOYEE_ID, GUARD_ID, NCR_GUARD_ID,
    AWOL_GUARD_ID, AWOL_CAND_GUARD_ID, AWOL_CONFIRM_GUARD_ID,
    DETACHMENT_ID, NCR_DETACHMENT_ID, awolWeekOf: thisMonday,
    AWOL_BATCH_ID, AWOL_CASE_ID, AWOL_CAND_CASE_ID, AWOL_CONFIRM_CASE_ID,
    TRAINING_MODULE_ID, UIR_FIXTURE_ID,
  })
}

main().catch((e) => die(e.message || String(e)))

// scripts/guides/seed-post-setup-capture.mjs
//
// Fabricates the ONE site the supervisor guide's "Setting up your posts"
// figures are captured against, on the LOCAL e2e stack only.
//
//   set -a; . e2e/fixtures/test-env.sh; set +a
//   node e2e/fixtures/seed-db.mjs                    # base fixture users
//   node scripts/guides/seed-post-setup-capture.mjs  # this
//   node scripts/guides/seed-post-setup-capture.mjs --revert
//
// Why a dedicated site rather than the e2e province detachment: the site name
// is IN the screenshot ("Set up posts — …"), and the e2e fixtures' names are
// deliberately marked as fixtures. This one reads like a real client site
// without being one, and lives only in a throwaway local database.
//
// Why fabricated at all rather than captured from prod like the rest of the
// portal guide's figures: Post setup is a WRITE flow, and the states worth
// photographing (no posts yet, a fresh seed, an over-authorization warning)
// are exactly the states a real site must not be put into for a screenshot.
//
// The IDOF ledger below is what makes three of the four figures possible:
// `seedFromIdof` reads it to generate rows, and `evaluateGate` reads it for
// the reconciliation counter. Six day-shift posts Mon-Sat and five on Sunday
// (so the generated table demonstrates a post that is not active every day),
// four night-shift posts every day.

import { serviceClient } from './lib-guide-auth.mjs'

const DETACHMENT_ID = 'c01de700-0000-4000-8000-00000000c001'
const CLIENT_ID = 'c01c11e0-0000-4000-8000-00000000c001'
const IDOF_DS_ID = 'c01d0f00-0000-4000-8000-00000000c001'
const IDOF_NS_ID = 'c01d0f00-0000-4000-8000-00000000c002'
const SUPERVISOR_LINK_ID = 'c0151920-0000-4000-8000-00000000c001'

const revert = process.argv.includes('--revert')
const sb = serviceClient()

async function run(label, p) {
  const { error } = await p
  if (error) throw new Error(`[guides] ${label}: ${error.message}`)
  console.log(`[guides] ${label} ok`)
}

if (revert) {
  // Children first — detachment_posts / proposals may exist from a capture run.
  await run('delete proposal items', sb.from('detachment_post_proposal_items').delete().in(
    'proposal_id',
    (await sb.from('detachment_post_proposals').select('id').eq('detachment_id', DETACHMENT_ID)).data?.map(r => r.id) ?? ['00000000-0000-0000-0000-000000000000'],
  ))
  await run('delete proposals', sb.from('detachment_post_proposals').delete().eq('detachment_id', DETACHMENT_ID))
  // posts go with the detachment delete below (cascade): a capture run can leave DAR on, and such a site keeps an active post
  await run('delete idof', sb.from('idof_entries').delete().eq('detachment_id', DETACHMENT_ID))
  await run('delete supervisor link', sb.from('detachment_supervisors').delete().eq('detachment_id', DETACHMENT_ID))
  await run('delete detachment', sb.from('detachments').delete().eq('id', DETACHMENT_ID))
  await run('delete client', sb.from('clients').delete().eq('id', CLIENT_ID))
  console.log('[guides] capture fixture reverted')
  process.exit(0)
}

// The supervisor employee row the base e2e seed created — the capture signs in
// as that user, so the new site has to be linked to the same employee.
const { data: supEmp, error: supErr } = await sb
  .from('employees').select('id')
  .eq('user_id', process.env.E2E_TEST_SUPERVISOR_ID).maybeSingle()
if (supErr) throw new Error(`[guides] read supervisor employee: ${supErr.message}`)
if (!supEmp) throw new Error('[guides] no supervisor employee — run `node e2e/fixtures/seed-db.mjs` first')

await run('client', sb.from('clients').upsert([{ id: CLIENT_ID, name: 'Northgate Property Group' }], { onConflict: 'id' }))

await run('detachment', sb.from('detachments').upsert([{
  id: DETACHMENT_ID,
  name: 'Northgate Plaza',
  client_id: CLIENT_ID,
  status: 'operational',
  area: 'NCR',
  city: 'Quezon City',
  // Duty windows are what make the DAR readiness card render its real label
  // rather than the "duty hours missing" one; they are also the greyed hints
  // behind every post's DS in/out and NS in/out fields.
  duty_ds_start: '07:00:00',
  duty_ds_end: '19:00:00',
  duty_ns_start: '19:00:00',
  duty_ns_end: '07:00:00',
  is_dar_enabled: false,
}], { onConflict: 'id' }))

await run('supervisor link', sb.from('detachment_supervisors').upsert([{
  id: SUPERVISOR_LINK_ID, detachment_id: DETACHMENT_ID, employee_id: supEmp.id,
}], { onConflict: 'id' }))

const idofBase = {
  detachment_id: DETACHMENT_ID,
  request_type: 'increase',
  post_type: 'permanent',
  post_assignment: 'General',
  start_date: '2026-01-01',
  end_date: null,
  hours_per_day: 12,
  idof_type: 'permanent',
  // Every per-day column on BOTH shifts is listed on every row: a PostgREST
  // bulk upsert takes its column set from the union of the rows and sends NULL
  // for anything a row omits, which these NOT NULL columns reject.
  mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0, sun_ds_count: 0,
  mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0, sun_ns_count: 0,
}

await run('idof', sb.from('idof_entries').upsert([
  {
    ...idofBase, id: IDOF_DS_ID, shift: 'day', idof_number: 'IDOF-2026-0041',
    mon_ds_count: 6, tue_ds_count: 6, wed_ds_count: 6, thu_ds_count: 6, fri_ds_count: 6, sat_ds_count: 6, sun_ds_count: 5,
  },
  {
    ...idofBase, id: IDOF_NS_ID, shift: 'night', idof_number: 'IDOF-2026-0042',
    mon_ns_count: 4, tue_ns_count: 4, wed_ns_count: 4, thu_ns_count: 4, fri_ns_count: 4, sat_ns_count: 4, sun_ns_count: 4,
  },
], { onConflict: 'id' }))

console.log(`[guides] capture fixture ready — detachment ${DETACHMENT_ID} (Northgate Plaza)`)
console.log(`[guides] ?det=${DETACHMENT_ID}`)

// scripts/guides/world/base.mjs
//
// The guide world's skeleton: the two sign-in users, three clients and
// detachments, every supervisor and guard, the Harborview Exchange post pool
// (plus small pools for the other two sites), supervisor links and the IDOF
// authorizations the roster, coverage and deviation figures count against.
// Every section seeder builds on these rows. Values come from ../guide-world.mjs.

import {
  CLIENTS, DETACHMENTS, GUARDS, GUIDE_ADMIN, GUIDE_SUPERVISOR, HARBORVIEW_POSTS, SUPERVISORS, guideId,
} from '../guide-world.mjs'

const ALL_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']

// Smaller pools for the two secondary sites: enough for the picker, My Sites
// and the deviation table to show more than one row.
const SECONDARY_POSTS = {
  lakeside: [
    { code: 'DC', name: 'Detachment Commander', shift: 'DS', command_role: 'dc' },
    { code: 'P1', name: 'Main Gate', shift: 'BOTH' },
    { code: 'P2', name: 'Lobby Reception', shift: 'DS' },
    { code: 'P3', name: 'Parking Entrance', shift: 'BOTH' },
    { code: 'P4', name: 'Roving', shift: 'BOTH' },
  ],
  bayfront: [
    { code: 'P1', name: 'Truck Gate', shift: 'BOTH' },
    { code: 'P2', name: 'Warehouse A Dock', shift: 'BOTH' },
    { code: 'P3', name: 'Admin Building', shift: 'DS' },
  ],
}

// Per-day authorized headcount, by shift: what the IDOF ledger says the client
// pays for. Harborview's day shift drops by one on Sunday (the loading bay is shut).
const AUTHORIZED = {
  harborview: { ds: [20, 20, 20, 20, 20, 20, 19], ns: [11, 11, 11, 11, 11, 11, 11] },
  lakeside: { ds: [4, 4, 4, 4, 4, 4, 4], ns: [2, 2, 2, 2, 2, 2, 2] },
  bayfront: { ds: [3, 3, 3, 3, 3, 3, 3], ns: [2, 2, 2, 2, 2, 2, 2] },
}

function postRows(detKey, posts, idBase) {
  const det = DETACHMENTS[detKey]
  return posts.map((p, i) => ({
    id: p.id ?? guideId('b057', idBase + i + 1),
    detachment_id: det.id,
    post_code: p.code,
    post_name: p.name,
    display_order: p.display_order ?? i + 1,
    shift_filter: p.shift,
    command_role: p.command_role ?? null,
    post_type: 'permanent',
    is_active: true,
    // Harborview's P5 (loading bay) is shut on Sundays — the one post that is
    // not active every day, matching AUTHORIZED.harborview.ds[6].
    days_active: detKey === 'harborview' && p.code === 'P5' ? ALL_DAYS.slice(0, 6) : ALL_DAYS,
  }))
}

const ALL_POSTS = [
  ...postRows('harborview', HARBORVIEW_POSTS, 0),
  ...postRows('lakeside', SECONDARY_POSTS.lakeside, 100),
  ...postRows('bayfront', SECONDARY_POSTS.bayfront, 200),
]

const IDOF_ROWS = Object.entries(AUTHORIZED).flatMap(([key, a], i) => {
  const base = {
    detachment_id: DETACHMENTS[key].id,
    request_type: 'increase',
    post_type: 'permanent',
    post_assignment: 'General',
    start_date: '2026-01-01',
    end_date: null,
    hours_per_day: 12,
    idof_type: 'permanent',
  }
  const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
  // Every per-day column on BOTH shifts on every row: a bulk upsert sends NULL
  // for a column one row omits, which these NOT NULL columns reject.
  const zero = Object.fromEntries(days.flatMap((d) => [[`${d}_ds_count`, 0], [`${d}_ns_count`, 0]]))
  return [
    { ...base, ...zero, id: guideId('1d0f', i * 2 + 1), shift: 'day', idof_number: `IDOF-2026-${String(501 + i * 2)}`,
      ...Object.fromEntries(days.map((d, j) => [`${d}_ds_count`, a.ds[j]])) },
    { ...base, ...zero, id: guideId('1d0f', i * 2 + 2), shift: 'night', idof_number: `IDOF-2026-${String(502 + i * 2)}`,
      ...Object.fromEntries(days.map((d, j) => [`${d}_ns_count`, a.ns[j]])) },
  ]
})

function employeeRow(p, type, extra = {}) {
  return {
    id: p.employeeId,
    employee_type: type,
    status: 'on_duty',
    first_name: p.first,
    middle_name: p.middle,
    last_name: p.last,
    full_name: p.fullName,
    gender: p.gender,
    guard_code: p.guardCode,
    contact_number: p.phone,
    detachment_id: DETACHMENTS[p.detachment].id,
    employment_type: 'field_employee',
    start_date: '2024-03-01',
    ...extra,
  }
}

async function ensureAuthUser(sb, uid, email, password) {
  const { data: existing } = await sb.auth.admin.getUserById(uid)
  if (existing?.user) {
    const { error } = await sb.auth.admin.updateUserById(uid, { password, email_confirm: true })
    if (error) throw new Error(`[guides] update auth user ${email}: ${error.message}`)
    return
  }
  const { error } = await sb.auth.admin.createUser({ id: uid, email, password, email_confirm: true })
  if (error) throw new Error(`[guides] create auth user ${email}: ${error.message}`)
}

export async function seed({ sb, run, password }) {
  await ensureAuthUser(sb, GUIDE_ADMIN.userId, GUIDE_ADMIN.email, password)
  await ensureAuthUser(sb, GUIDE_SUPERVISOR.userId, GUIDE_SUPERVISOR.email, password)
  const nowIso = new Date().toISOString()
  await run('profiles', sb.from('profiles').upsert([
    { id: GUIDE_ADMIN.userId, email: GUIDE_ADMIN.email, full_name: GUIDE_ADMIN.fullName,
      first_name: GUIDE_ADMIN.first, middle_name: GUIDE_ADMIN.middle, last_name: GUIDE_ADMIN.last,
      roles: ['super_admin', 'admin'], status: 'active', last_accessibility_at: nowIso },
    // A fresh last_accessibility_at, else middleware sends every non-admin
    // /dashboard hit to the 15-day accessibility form.
    { id: GUIDE_SUPERVISOR.userId, email: GUIDE_SUPERVISOR.email, full_name: GUIDE_SUPERVISOR.fullName,
      first_name: GUIDE_SUPERVISOR.first, middle_name: GUIDE_SUPERVISOR.middle, last_name: GUIDE_SUPERVISOR.last,
      // The roles a linked supervisor account gets in production
      // (computeRolesForEmployeeType('supervisor') in lib/roles.ts).
      roles: ['guard', 'supervisor'], status: 'active', last_accessibility_at: nowIso },
  ], { onConflict: 'id' }))

  await run('clients', sb.from('clients').upsert(Object.values(CLIENTS).map((c) => ({ id: c.id, name: c.name })), { onConflict: 'id' }))

  await run('detachments', sb.from('detachments').upsert(Object.entries(DETACHMENTS).map(([, d]) => ({
    id: d.id,
    name: d.name,
    client_id: CLIENTS[d.client].id,
    status: 'operational',
    area: d.area,
    city: d.city,
    address_1: d.address_1,
    latitude: d.latitude,
    longitude: d.longitude,
    geocode_precision: 'rooftop',
    duty_ds_start: d.ds[0], duty_ds_end: d.ds[1],
    duty_ns_start: d.ns[0], duty_ns_end: d.ns[1],
    allows_consecutive_do: false,
    reliever_ratio: '4:1',
    start_date: '2024-03-01',
  })), { onConflict: 'id' }))

  const supervisorSelf = { ...GUIDE_SUPERVISOR, detachment: 'harborview' }
  const people = [
    employeeRow(supervisorSelf, 'supervisor', { user_id: GUIDE_SUPERVISOR.userId, contact_number: '0900 000 0001' }),
    ...SUPERVISORS.map((p) => employeeRow(p, 'supervisor')),
    ...GUARDS.map((p) => employeeRow(p, 'guard')),
  ]
  // New rows start on_duty; an existing row keeps its status, because sections
  // own status changes (the roster puts guards on leave) and re-seeding one
  // section re-runs base first.
  await run('employees (new)', sb.from('employees').upsert(people, { onConflict: 'id', ignoreDuplicates: true }))
  await run('employees', sb.from('employees').upsert(
    people.map(({ status: _status, ...rest }) => rest),
    { onConflict: 'id' },
  ))

  await run('detachment_supervisors', sb.from('detachment_supervisors').upsert(
    Object.values(DETACHMENTS).map((d, i) => ({
      id: guideId('5e70', i + 1), detachment_id: d.id, employee_id: GUIDE_SUPERVISOR.employeeId,
    })),
    { onConflict: 'id' },
  ))

  await run('detachment_posts', sb.from('detachment_posts').upsert(ALL_POSTS, { onConflict: 'id' }))
  // After the posts: a site with DAR on needs an active one. The upsert above leaves the column alone, so a re-run
  // does not switch DAR off and restart the date it owns hours from.
  await run('detachments (DAR on)', sb.from('detachments').update({ is_dar_enabled: true }).in('id', Object.values(DETACHMENTS).map((d) => d.id)))
  await run('idof_entries', sb.from('idof_entries').upsert(IDOF_ROWS, { onConflict: 'id' }))
}

export async function revert({ sb, run }) {
  const detIds = Object.values(DETACHMENTS).map((d) => d.id)
  await run('idof_entries', sb.from('idof_entries').delete().in('detachment_id', detIds))
  // posts go with the detachments below (cascade): a site with DAR on keeps an active post
  await run('detachment_supervisors', sb.from('detachment_supervisors').delete().in('detachment_id', detIds))
  await run('employees', sb.from('employees').delete().in('id', [
    GUIDE_SUPERVISOR.employeeId, ...SUPERVISORS.map((p) => p.employeeId), ...GUARDS.map((p) => p.employeeId),
  ]))
  await run('detachments', sb.from('detachments').delete().in('id', detIds))
  await run('clients', sb.from('clients').delete().in('id', Object.values(CLIENTS).map((c) => c.id)))
  await run('profiles', sb.from('profiles').delete().in('id', [GUIDE_ADMIN.userId, GUIDE_SUPERVISOR.userId]))
  for (const uid of [GUIDE_ADMIN.userId, GUIDE_SUPERVISOR.userId]) {
    const { error } = await sb.auth.admin.deleteUser(uid)
    if (error && !/not found/i.test(error.message)) throw new Error(`[guides] delete auth user: ${error.message}`)
  }
}

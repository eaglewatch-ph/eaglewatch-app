import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { randomBytes } from 'node:crypto'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { isLocalSupabaseUrl } from './local-url.mjs'

// LOCAL ONLY: enabling gapless numbering renumbers a client's groups. A Vercel
// preview shares prod-like data, so unlike seed.ts this refuses previews too.
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`store-groups e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

const must = <T,>(r: { data: T; error: { message: string } | null }, what: string): T => {
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r.data
}

// ── PR 3 fixtures (frozen DMC + the one-SA rule) ───────────────────────────────────────────────────────────────
// Everything below is created with the names/codes in these constants so a worker killed mid-run can be swept
// by the next run (see sweepExtras): E2E-SG branches, E2E-SG-* guard codes, one payroll batch, one period code.
export const E2E_PERIOD_CODE = 'E2E-SG-DMC'
const E2E_BATCH_NUMBER = 9001
const E2E_GUARD_PREFIX = 'E2E-SG-'
// A supervisor-type employee whose id sorts BELOW every real SA's (the seeded SA is ...-8000-...-00000000000a): the
// old "lowest employee id wins" rule would have picked this one, the canonical key must not.
const LOW_SUPERVISOR_ID = 'e2e0e3b0-0000-4000-7000-5e0000000001'
// The 'sa'-type employee that must win against LOW_SUPERVISOR_ID although its id sorts ABOVE it (no auth user: the D6 proof
// never depends on a signed-in SA).
const WINNER_SA_ID = 'e2e0e3b0-0000-4000-7000-5e0000000002'
export const OLD_GROUP_NAME = 'Old Name'
export const NEW_GROUP_NAME = 'New Name'

// A live IDOF requirement every day: the Manpower and Manhour Deviation pages only list a branch that has one.
const idofRow = (detachment_id: string) => ({
  detachment_id, post_assignment: 'E2E', request_type: 'increase', shift: 'day', post_type: 'permanent',
  start_date: '2026-01-01', end_date: null, hours_per_day: 12, photo_urls: [],
  mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1, sun_ds_count: 1,
  mon_count: 1, tue_count: 1, wed_count: 1, thu_count: 1, fri_count: 1, sat_count: 1, sun_count: 1,
})

export type SeedPeriod = { periodCode: string; start: string; end: string }
type DbErr = { error: { message: string } | null }

// Every file this run put under a detachment's DMC folders; throws when the listing or the removal fails.
async function removeDmcFiles(s: SupabaseClient, prefix: string) {
  const files: string[] = []
  const walk = async (p: string): Promise<void> => {
    const { data, error } = await s.storage.from('dmc-documents').list(p, { limit: 1000 })
    if (error) throw new Error(`list dmc-documents/${p}: ${error.message}`)
    for (const f of data ?? []) {
      if (f.id) files.push(`${p}/${f.name}`)
      else await walk(`${p}/${f.name}`)
    }
  }
  await walk(prefix)
  if (files.length) {
    const { error } = await s.storage.from('dmc-documents').remove(files)
    if (error) throw new Error(`remove dmc-documents files under ${prefix}: ${error.message}`)
  }
}

// Every DMC row, line item (cascade), sign token and stored PDF the e2e period produced. Idempotent; throws on any failure.
async function purgeDmc(s: SupabaseClient, periodCode: string) {
  const errs: string[] = []
  const ok = (what: string, r: DbErr) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
  const docs = await s.from('dmc_documents').select('detachment_id').eq('period_code', periodCode)
  ok('find dmc documents', docs)
  const detIds = [...new Set(((docs.data ?? []) as { detachment_id: string }[]).map((d) => d.detachment_id))]
  for (const id of detIds) {
    try { await removeDmcFiles(s, `${id}/${periodCode}`) } catch (e) { errs.push((e as Error).message) }
  }
  ok('delete dmc documents', await s.from('dmc_documents').delete().eq('period_code', periodCode))
  ok('delete sign tokens', await s.from('dmc_sign_tokens').delete().eq('period_code', periodCode))
  if (errs.length) throw new Error(errs.join('; '))
}

// Leftovers of a killed earlier run: employees, clientless branches, the period and its batch. Branches inside the
// client are swept by the caller (their DMC rows must be purged first, which is why this runs before that sweep).
async function sweepExtras(s: SupabaseClient) {
  await purgeDmc(s, E2E_PERIOD_CODE)
  must(await s.from('employees').delete().like('guard_code', `${E2E_GUARD_PREFIX}%`).select('id'), 'sweep: e2e-sg employees')
  must(await s.from('detachments').delete().is('client_id', null).like('name', 'E2E-SG %').select('id'), 'sweep: clientless branches')
  must(await s.from('payroll_periods').delete().eq('period_code', E2E_PERIOD_CODE).select('id'), 'sweep: period')
  must(await s.from('payroll_batches').delete().eq('batch_number', E2E_BATCH_NUMBER).select('id'), 'sweep: batch')
}

export async function seedStoreGroups(clientName: 'Planet Sports' | 'McDonalds', opts: { linkSaEmail?: string; saEmail?: string } = {}) {
  const s = db()
  let client = must(await s.from('clients').select('id, gapless_store_groups').eq('name', clientName).maybeSingle(), 'client')
  let createdClient = false
  if (!client) {
    client = must(await s.from('clients').insert({ name: clientName }).select('id, gapless_store_groups').single(), 'create client')
    createdClient = true
  }
  const clientId = (client as { id: string }).id
  let flagKnown = createdClient   // a brand-new client row starts with the flag off
  let wasEnabled = false   // read AFTER the pre-clean sweep below: a killed run's leftover flag is not "original"

  // Cleanup state is declared up front so a failure part-way through seeding can still undo what was created.
  let branchIds: string[] = []
  let saEmployeeId: string | null = null
  let before: { id: string; store_group: number | null }[] = []
  let namesBefore: { store_group: number; name: string }[] = []
  let relieversBefore: { store_group: number; detachment_id: string }[] = []
  let logCutoff = 0   // renumber-log rows with id > this were written during this run
  const idByName = new Map<string, string>()
  // Undo steps registered by the PR 3 helpers below; restore() runs them newest-first, after the gapless flag is off and
  // before the branches are deleted. Each one throws when any of its cleanup calls fails.
  const undos: { what: string; run: () => Promise<void> }[] = []
  let saEmployeeName: string | null = null
  // The signed-in E2E SA (resolved by linkSaEmail or saEmail), for specs that need the real SA but not on every branch.
  let realSaId: string | null = null
  let lowName: string | null = null   // the shared lower-id supervisor, created by the first seedExtraSa call

  async function restore() {
    const errs: string[] = []
    const ok = (what: string, r: { error: { message: string } | null }) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    // Flag OFF before ANY write below: while it is on, deleting the E2E branches and putting the stored numbers back would each
    // trigger a gapless renumber that undoes the very values being restored. Seeding only enables the flag after the original
    // was read (flagKnown), so when it is unknown there is nothing to turn off.
    if (flagKnown) ok('flag off', await s.from('clients').update({ gapless_store_groups: false }).eq('id', clientId))
    for (const u of undos.splice(0).reverse()) {
      try { await u.run() } catch (e) { errs.push(`${u.what}: ${(e as Error).message}`) }
    }
    if (saEmployeeId && branchIds.length) ok('unlink sa', await s.from('detachment_supervisors').delete().in('detachment_id', branchIds).eq('employee_id', saEmployeeId))
    if (branchIds.length) ok('delete relievers on E2E branches', await s.from('store_group_relievers').delete().in('detachment_id', branchIds))
    if (branchIds.length) ok('delete idof', await s.from('idof_entries').delete().in('detachment_id', branchIds))   // 5 literal ids: not a wide-scope filter
    if (branchIds.length) ok('delete branches', await s.from('detachments').delete().in('id', branchIds))
    for (const b of before) ok(`restore ${b.id}`, await s.from('detachments').update({ store_group: b.store_group }).eq('id', b.id))
    ok('clear names', await s.from('store_group_names').delete().eq('client_id', clientId))
    if (namesBefore.length) ok('restore names', await s.from('store_group_names').insert(namesBefore.map((n) => ({ ...n, client_id: clientId }))))
    // The reliever pointers go back exactly as they were (they were deleted with the E2E branches or moved by renumbers).
    ok('clear relievers', await s.from('store_group_relievers').delete().eq('client_id', clientId))
    if (relieversBefore.length) ok('restore relievers', await s.from('store_group_relievers').insert(relieversBefore.map((r) => ({ ...r, client_id: clientId }))))
    // Original flag LAST, once numbers, names and relievers are back. Enabling is a plain column update (clients has no trigger
    // on it); nothing renumbers until a later write touches the client's branches. Only written when the original was actually
    // read (a seed that died before that point must not guess).
    if (flagKnown) ok('flag back', await s.from('clients').update({ gapless_store_groups: wasEnabled }).eq('id', clientId))
    // Only the log rows written DURING this run; rows that were already there are somebody's audit trail.
    ok('clear log', await s.from('store_group_renumber_log').delete().eq('client_id', clientId).gt('id', logCutoff))
    if (createdClient) ok('delete client', await s.from('clients').delete().eq('id', clientId))
    if (errs.length) throw new Error(`store-groups e2e restore left the local DB dirty:\n${errs.join('\n')}`)
  }

  try {
    // Renumber-log cutoff first, so the sweep's own writes are cleaned up by restore() too.
    const lastLog = must(await s.from('store_group_renumber_log').select('id').order('id', { ascending: false }).limit(1), 'log cutoff') as { id: number }[]
    logCutoff = lastLog[0]?.id ?? 0

    await sweepExtras(s)   // before the branch sweep below: it deletes branches the DMC rows still point at

    // PRE-CLEAN. A worker killed mid-run (Ctrl-C, timeout, crash) never reaches restore(), leaving E2E-SG branches, the
    // gapless flag ON and E2E names behind - and this run would then record that mess as the "original" state and
    // faithfully restore it. Sweep first, then read the original below.
    if (!createdClient) {
      const stale = must(await s.from('detachments').select('id').eq('client_id', clientId).like('name', 'E2E-SG %'), 'sweep: find') as { id: string }[]
      const staleNames = [
        ...(must(await s.from('store_group_names').select('store_group, name').eq('client_id', clientId).like('name', 'E2E %'), 'sweep: names') as { store_group: number; name: string }[]),
        ...(must(await s.from('store_group_names').select('store_group, name').eq('client_id', clientId).in('name', [OLD_GROUP_NAME, NEW_GROUP_NAME]), 'sweep: pr3 names') as { store_group: number; name: string }[]),
      ]
      if (stale.length || staleNames.length) {
        const staleIds = stale.map((r) => r.id)
        console.warn(
          `[store-groups e2e] LEFTOVERS from an earlier run that never cleaned up (client "${clientName}"): ${staleIds.length} E2E-SG branch(es), ` +
          `${staleNames.length} E2E group name(s). Sweeping them and forcing gapless_store_groups=false before reading the original state. ` +
          'Real groups the earlier run renumbered cannot be un-renumbered; check the local data if it matters.',
        )
        // Flag off FIRST so none of the deletes below renumber the client's real groups.
        must(await s.from('clients').update({ gapless_store_groups: false }).eq('id', clientId).select('id'), 'sweep: flag off')
        if (staleIds.length) {
          must(await s.from('detachment_supervisors').delete().in('detachment_id', staleIds).select('detachment_id'), 'sweep: supervisors')
          must(await s.from('store_group_relievers').delete().in('detachment_id', staleIds).select('detachment_id'), 'sweep: relievers')
          must(await s.from('idof_entries').delete().in('detachment_id', staleIds).select('detachment_id'), 'sweep: idof')
          must(await s.from('store_group_renumber_log').delete().in('detachment_id', staleIds).select('id'), 'sweep: log')
          must(await s.from('detachments').delete().in('id', staleIds).select('id'), 'sweep: branches')
        }
        must(await s.from('store_group_names').delete().eq('client_id', clientId).like('name', 'E2E %').select('store_group'), 'sweep: names delete')
        must(await s.from('store_group_names').delete().eq('client_id', clientId).in('name', [OLD_GROUP_NAME, NEW_GROUP_NAME]).select('store_group'), 'sweep: pr3 names delete')
      }
      wasEnabled = (must(await s.from('clients').select('gapless_store_groups').eq('id', clientId).single(), 'original flag') as { gapless_store_groups: boolean }).gapless_store_groups
      flagKnown = true
    }

    // Remember everything this test can change, to restore it exactly.
    before = must(await s.from('detachments').select('id, store_group').eq('client_id', clientId), 'snapshot') as { id: string; store_group: number | null }[]
    namesBefore = must(await s.from('store_group_names').select('store_group, name').eq('client_id', clientId), 'names') as { store_group: number; name: string }[]
    relieversBefore = must(await s.from('store_group_relievers').select('store_group, detachment_id').eq('client_id', clientId), 'relievers') as { store_group: number; detachment_id: string }[]

    // Six E2E branches with gaps. Alpha 1 + Alpha 3 + Alpha 4 share group 3 (a three-member group, so moving two of
    // them to "+ New group" has a remaining sibling to differ from); Alpha 2 → 7, Bravo 1 → 9; Spare is ungrouped and has no SA label (the replacement in the reassign test: the
    // RPC copies the old branch's group AND raw SA label onto it).
    const rows = [
      { name: 'E2E-SG Alpha 1', sa_name_raw: 'E2E SA Alpha', store_group: 3 },
      { name: 'E2E-SG Alpha 3', sa_name_raw: 'E2E SA Alpha', store_group: 3 },
      { name: 'E2E-SG Alpha 4', sa_name_raw: 'E2E SA Alpha', store_group: 3 },
      { name: 'E2E-SG Alpha 2', sa_name_raw: 'E2E SA Alpha', store_group: 7 },
      { name: 'E2E-SG Bravo 1', sa_name_raw: 'E2E SA Bravo', store_group: 9 },
      { name: 'E2E-SG Spare', sa_name_raw: null, store_group: null },
    ].map((r) => ({ ...r, status: 'operational', area: 'NCR', city: 'Manila', client_id: clientId }))
    const inserted = must(await s.from('detachments').insert(rows).select('id, name'), 'insert branches') as { id: string; name: string }[]
    branchIds = inserted.map((r) => r.id)
    for (const r of inserted) idByName.set(r.name, r.id)

    // A live IDOF requirement every day, so the Manpower pages show them (hasLiveRequirement).
    must(await s.from('idof_entries').insert(branchIds.map(idofRow)), 'insert idof')

    // Optional: make the signed-in E2E SA the Security Assistant of EVERY E2E branch (one SA key, so no group
    // splits). Done before enabling, so no renumber runs mid-link; undone first in restore().
    const saEmail = opts.linkSaEmail ?? opts.saEmail
    if (saEmail) {
      const list = await s.auth.admin.listUsers({ perPage: 200 })
      if (list.error) throw new Error(`list users: ${list.error.message}`)
      const user = list.data.users.find((u) => u.email?.toLowerCase() === saEmail.toLowerCase())
      if (!user) throw new Error(`no auth user for ${saEmail}`)
      const emp = must(await s.from('employees').select('id, full_name').eq('user_id', user.id).maybeSingle(), 'sa employee') as { id: string; full_name: string | null } | null
      if (!emp) throw new Error(`${saEmail} has no employees row`)
      realSaId = emp.id
      saEmployeeName = emp.full_name
      if (opts.linkSaEmail) {
        saEmployeeId = emp.id
        must(await s.from('detachment_supervisors').insert(branchIds.map((detachment_id) => ({ detachment_id, employee_id: emp.id, position: 'Security Assistant' }))), 'link sa')
      }
    }

    must(await s.from('clients').update({ gapless_store_groups: true }).eq('id', clientId), 'enable')
    must(await s.rpc('renumber_store_groups', { p_client_id: clientId, p_source: 'e2e' }), 'renumber')

  } catch (e) {
    // Seeding failed part-way: undo what was created so a shared stack is never left dirty, then surface the error.
    try { await restore() } catch (r) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(r as Error).message}`) }
    throw e
  }

  async function groupsOf(): Promise<Record<string, number | null>> {
    const rows = must(await s.from('detachments').select('name, store_group').in('id', branchIds), 'groups') as { name: string; store_group: number | null }[]
    return Object.fromEntries(rows.map((r) => [r.name, r.store_group]))
  }
  // Every number stored for the client's ACTIVE branches (the set M the gapless rule is about), not just the E2E
  // branches: what any page must show is exactly this set, and it must be 1..N with no holes.
  async function storedGroups(): Promise<number[]> {
    const rows = must(await s.from('detachments').select('store_group').eq('client_id', clientId).in('status', ['operational', 'single_post']).not('store_group', 'is', null), 'stored groups') as { store_group: number }[]
    return [...new Set(rows.map((r) => r.store_group))].sort((a, b) => a - b)
  }
  async function labelOf(name: string) {
    return must(await s.rpc('store_group_label_for', { p_detachment_id: idByName.get(name) }), 'label') as { store_group: number | null; name: string | null }
  }

  // ── PR 3 helpers (frozen DMC + the one-SA rule) ────────────────────────────────────────────────────────────────
  // Each one creates rows, registers an undo that restore() runs (newest first), and that undo THROWS if any cleanup
  // call fails, so a dirty database is never reported as clean.

  // A closed payroll period that ended 11-20 days ago, in a batch of its own (so periodLockState's single-row lookup
  // can never see a second period), and the detachment moved into that batch. periodLockState (lib/dtr-scope.ts) and
  // the DMC page both read exactly: detachments.batch_id -> payroll_periods(batch_id, start<=end<=end, status 'closed').
  async function seedClosedPayrollPeriod(detachmentId: string): Promise<SeedPeriod> {
    const end = addDaysPHT(todayPHT(), -20)
    const start = addDaysPHT(end, -9)
    const batch = must(await s.from('payroll_batches').insert({
      batch_number: E2E_BATCH_NUMBER, start_day: 1, end_day: 15, receive_hours_day: 16, release_pay_day: 19, active: false,
    }).select('id').single(), 'insert batch') as { id: string }
    undos.push({ what: 'closed payroll period', run: async () => {
      const errs: string[] = []
      const ok = (what: string, r: DbErr) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
      try { await purgeDmc(s, E2E_PERIOD_CODE) } catch (e) { errs.push((e as Error).message) }
      ok('delete period', await s.from('payroll_periods').delete().eq('batch_id', batch.id))
      ok('detach branch from batch', await s.from('detachments').update({ batch_id: null }).eq('id', detachmentId))
      ok('delete batch', await s.from('payroll_batches').delete().eq('id', batch.id))
      if (errs.length) throw new Error(errs.join('; '))
    } })
    must(await s.from('payroll_periods').insert({ period_code: E2E_PERIOD_CODE, start_date: start, end_date: end, batch_id: batch.id, status: 'closed' }), 'insert period')
    must(await s.from('detachments').update({ batch_id: batch.id }).eq('id', detachmentId).select('id'), 'branch into batch')
    return { periodCode: E2E_PERIOD_CODE, start, end }
  }

  // One E2E guard on the branch with a DTR cell per entry of hoursByDay ('YYYY-MM-DD' -> hours rendered). The DMC reads
  // dtr_entries and nothing else, so the cells are written directly instead of through guard_soundoffs and the DTR
  // trigger; a day above 12 hours is what produces the beyond_12h case.
  async function seedDtrRows(detachmentId: string, period: SeedPeriod, hoursByDay: Record<string, number>): Promise<{ guardId: string }> {
    const guard = must(await s.from('employees').insert({
      first_name: 'Sgguard', last_name: 'E2E', employee_type: 'guard', status: 'on_duty',
      guard_code: `${E2E_GUARD_PREFIX}G1`, detachment_id: detachmentId, shift: 'DS',
    }).select('id').single(), 'insert guard') as { id: string }
    undos.push({ what: 'dtr rows', run: async () => {
      const errs: string[] = []
      const ok = (what: string, r: DbErr) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
      try { await purgeDmc(s, period.periodCode) } catch (e) { errs.push((e as Error).message) }   // dmc_line_items point at the guard
      ok('delete dtr', await s.from('dtr_entries').delete().eq('guard_id', guard.id))
      ok('delete guard', await s.from('employees').delete().eq('id', guard.id))
      if (errs.length) throw new Error(errs.join('; '))
    } })
    for (const day of Object.keys(hoursByDay)) {
      if (day < period.start || day > period.end) throw new Error(`dtr day ${day} is outside the period ${period.start}..${period.end}`)
    }
    must(await s.from('dtr_entries').insert(Object.entries(hoursByDay).map(([work_date, hours]) => ({
      guard_id: guard.id, detachment_id: detachmentId, work_date, status: 'present', shift: 'DS', source: 'soundoff',
      hours_rendered: hours, hours_worked: hours,
    }))), 'insert dtr')
    return { guardId: guard.id }
  }

  // Simulates a later correction of one DTR cell.
  async function setDtrHours(guardId: string, day: string, hours: number) {
    must(await s.from('dtr_entries').update({ hours_rendered: hours, hours_worked: hours }).eq('guard_id', guardId).eq('work_date', day).select('id').single(), 'set dtr hours')
  }

  // A second branch in Alpha 1's group (same SA key) whose payroll DMC was generated BEFORE Migration C: a live
  // dmc_documents row with render_props and group_label NULL, so signing and the bundle must render it from live data.
  // The gapless flag is off while the branch and its SA row go in: with it on, the first commit (a branch with no SA row
  // yet) would split it out of the group.
  async function seedLegacyDmcBranch(period: SeedPeriod): Promise<{ id: string; name: string }> {
    const a1 = idByName.get('E2E-SG Alpha 1')
    if (!a1) throw new Error('seedLegacyDmcBranch needs E2E-SG Alpha 1')
    const src = must(await s.from('detachments').select('store_group, sa_name_raw, batch_id').eq('id', a1).single(), 'alpha 1') as { store_group: number | null; sa_name_raw: string | null; batch_id: string | null }
    const srcSa = must(await s.from('detachment_supervisors').select('employee_id, position').eq('detachment_id', a1).eq('position', 'Security Assistant'), 'alpha 1 sa') as { employee_id: string; position: string }[]
    must(await s.from('clients').update({ gapless_store_groups: false }).eq('id', clientId), 'legacy: flag off')
    const name = 'E2E-SG Legacy'
    let id: string | null = null
    undos.push({ what: 'legacy dmc branch', run: async () => {
      const errs: string[] = []
      const ok = (what: string, r: DbErr) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
      try { await purgeDmc(s, period.periodCode) } catch (e) { errs.push((e as Error).message) }
      if (id) {
        ok('delete sa rows', await s.from('detachment_supervisors').delete().eq('detachment_id', id))
        ok('delete branch', await s.from('detachments').delete().eq('id', id))
      }
      if (errs.length) throw new Error(errs.join('; '))
    } })
    try {
      const row = must(await s.from('detachments').insert({
        name, status: 'operational', area: 'NCR', city: 'Manila', client_id: clientId,
        sa_name_raw: src.sa_name_raw, store_group: src.store_group, batch_id: src.batch_id,
      }).select('id').single(), 'insert legacy branch') as { id: string }
      id = row.id
      if (srcSa.length) must(await s.from('detachment_supervisors').insert(srcSa.map((r) => ({ detachment_id: row.id, employee_id: r.employee_id, position: r.position }))), 'legacy sa rows')
      must(await s.from('dmc_documents').insert({
        detachment_id: row.id, client_id: clientId, period_code: period.periodCode, period_type: 'payroll',
        period_start: period.start, period_end: period.end, prepared_by_name: 'E2E Preparer', reviewed_by_name: 'E2E Reviewer',
        group_label: null, render_props: null,
      }), 'insert legacy dmc')
    } finally {
      must(await s.from('clients').update({ gapless_store_groups: true }).eq('id', clientId), 'legacy: flag on')
    }
    must(await s.rpc('renumber_store_groups', { p_client_id: clientId, p_source: 'e2e' }), 'legacy: renumber')
    return { id: id!, name }
  }

  // Names the group a branch is in (a direct write, like restore(): the names table is cleared and put back there).
  async function nameGroupOf(branchName: string, groupName: string) {
    const group = (await groupsOf())[branchName] ?? (must(await s.from('detachments').select('store_group').eq('id', idByName.get(branchName)).single(), 'group of') as { store_group: number | null }).store_group
    if (group == null) throw new Error(`${branchName} has no group to name`)
    must(await s.from('store_group_names').upsert({ client_id: clientId, store_group: group, name: groupName }, { onConflict: 'client_id,store_group' }), 'name group')
    return group
  }

  // D6: the branch gets an 'sa'-type Security Assistant AND a supervisor-type employee whose id sorts BELOW the SA's, listed as a second
  // 'Security Assistant' junction row. The old "lowest employee id wins" rule would pick the supervisor; the canonical key must pick the SA.
  // who 'own' (default): a throwaway SA employee created here (no auth user), so the proof never depends on a signed-in SA;
  // who 'real': the signed-in E2E SA (seed with saEmail / linkSaEmail), for the SA's own-page check. A branch can hold only one
  // 'sa'-type row, so it must not already have one.
  async function seedExtraSa(detachmentId: string, who: 'own' | 'real' = 'own'): Promise<{ winnerId: string; winnerName: string; lowId: string; lowName: string }> {
    const rows = must(await s.from('detachment_supervisors').select('employee_id, employees(employee_type)').eq('detachment_id', detachmentId).eq('position', 'Security Assistant'), 'existing sa rows') as unknown as { employee_id: string; employees: { employee_type: string } | null }[]
    if (rows.some((r) => r.employees?.employee_type === 'sa')) throw new Error('seedExtraSa: the branch already has an sa-type Security Assistant (at most one per branch)')
    if (who === 'real' && (!realSaId || !saEmployeeName)) throw new Error('seedExtraSa(real): no signed-in SA was resolved (seed with saEmail or linkSaEmail)')
    const winnerId = who === 'real' ? realSaId! : WINNER_SA_ID
    if (!(LOW_SUPERVISOR_ID < winnerId)) throw new Error(`seedExtraSa: ${LOW_SUPERVISOR_ID} does not sort below ${winnerId}`)
    // full_name is derived from the name parts ("E2E, Lowsup"), so read it back instead of assuming how it is printed.
    if (lowName == null) {
      undos.push({ what: 'low supervisor', run: async () => {   // its junction rows go with it (ON DELETE CASCADE)
        const r = await s.from('employees').delete().eq('id', LOW_SUPERVISOR_ID)
        if (r.error) throw new Error(r.error.message)
      } })
      lowName = (must(await s.from('employees').insert({
        id: LOW_SUPERVISOR_ID, first_name: 'Lowsup', last_name: 'E2E', employee_type: 'supervisor', status: 'on_duty', guard_code: `${E2E_GUARD_PREFIX}LOW`,
      }).select('full_name').single(), 'insert low supervisor') as { full_name: string }).full_name
    }
    undos.push({ what: `extra sa (${who})`, run: async () => {
      const errs: string[] = []
      const ok = (what: string, r: DbErr) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
      ok('delete junction rows', await s.from('detachment_supervisors').delete().eq('detachment_id', detachmentId).in('employee_id', [winnerId, LOW_SUPERVISOR_ID]))
      if (who === 'own') ok('delete winner sa', await s.from('employees').delete().eq('id', WINNER_SA_ID))
      if (errs.length) throw new Error(errs.join('; '))
    } })
    let winnerName = saEmployeeName ?? ''
    if (who === 'own') {
      winnerName = (must(await s.from('employees').insert({
        id: WINNER_SA_ID, first_name: 'Winsa', last_name: 'E2E', employee_type: 'sa', status: 'on_duty', guard_code: `${E2E_GUARD_PREFIX}WIN`,
      }).select('full_name').single(), 'insert winner sa') as { full_name: string }).full_name
    }
    must(await s.from('detachment_supervisors').insert({ detachment_id: detachmentId, employee_id: winnerId, position: 'Security Assistant' }), 'link winner sa')
    must(await s.from('detachment_supervisors').insert({ detachment_id: detachmentId, employee_id: LOW_SUPERVISOR_ID, position: 'Security Assistant' }), 'link low supervisor')
    return { winnerId, winnerName, lowId: LOW_SUPERVISOR_ID, lowName }
  }

  // D6: a branch with no client and its own SA. The old client-keyed grouping dropped such a store into "Unassigned".
  async function seedClientlessDetachment(): Promise<{ id: string; name: string; saName: string }> {
    const name = 'E2E-SG Clientless'
    let detId: string | null = null
    let empId: string | null = null
    undos.push({ what: 'clientless detachment', run: async () => {
      const errs: string[] = []
      const ok = (what: string, r: DbErr) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
      if (detId) {
        ok('delete junction row', await s.from('detachment_supervisors').delete().eq('detachment_id', detId))
        ok('delete idof', await s.from('idof_entries').delete().eq('detachment_id', detId))
        ok('delete branch', await s.from('detachments').delete().eq('id', detId))
      }
      if (empId) ok('delete sa', await s.from('employees').delete().eq('id', empId))
      if (errs.length) throw new Error(errs.join('; '))
    } })
    const det = must(await s.from('detachments').insert({ name, status: 'operational', area: 'NCR', city: 'Manila', client_id: null }).select('id').single(), 'insert clientless') as { id: string }
    detId = det.id
    must(await s.from('idof_entries').insert(idofRow(det.id)), 'insert clientless idof')
    const emp = must(await s.from('employees').insert({
      first_name: 'Clientsa', last_name: 'E2E', employee_type: 'sa', status: 'on_duty', guard_code: `${E2E_GUARD_PREFIX}SA2`,
    }).select('id, full_name').single(), 'insert clientless sa') as { id: string; full_name: string }
    empId = emp.id
    must(await s.from('detachment_supervisors').insert({ detachment_id: det.id, employee_id: emp.id, position: 'Security Assistant' }), 'link clientless sa')
    return { id: det.id, name, saName: emp.full_name }
  }

  // A signing link for the period (what "Send for digital signing" mints), without the email. Removed with the DMC rows.
  async function issueSignToken(periodCode: string): Promise<string> {
    const token = randomBytes(32).toString('hex')
    must(await s.from('dmc_sign_tokens').insert({ token, client_id: clientId, period_code: periodCode, expires_at: new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString() }), 'issue token')
    return token
  }

  // Every row for one (branch, period, type), voided ones included, oldest first.
  async function dmcRows(detachmentId: string, periodCode: string, periodType: 'payroll' | 'beyond_12h' | 'billing') {
    return must(await s.from('dmc_documents').select('*').eq('detachment_id', detachmentId).eq('period_code', periodCode).eq('period_type', periodType).order('created_at', { ascending: true }), 'dmc rows') as Record<string, any>[]   // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  async function auditFor(resourceId: string, action: string) {
    return must(await s.from('audit_log').select('metadata, created_at').eq('resource_id', resourceId).eq('action', action).order('created_at', { ascending: true }), 'audit') as { metadata: Record<string, any>; created_at: string }[]   // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  return {
    clientId, branchIds, idByName, groupsOf, storedGroups, labelOf, restore,
    admin: s, saEmployeeId, saEmployeeName,
    seedClosedPayrollPeriod, seedDtrRows, setDtrHours, seedLegacyDmcBranch, nameGroupOf, seedExtraSa, seedClientlessDetachment,
    issueSignToken, dmcRows, auditFor,
  }
}

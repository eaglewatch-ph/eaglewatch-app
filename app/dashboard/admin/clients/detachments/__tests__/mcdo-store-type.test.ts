import { describe, it, expect, vi, beforeEach } from 'vitest'

// The post form's "McDo store type" field: the gate pairing, the write order and the partial-save wording of createDetachment /
// updateDetachment. The classification core and the Supabase client are mocked; `calls` records the order of every write.

const MCDO = '68b884c5-3658-43e8-b386-bbe68c14022e'
const POST = '1b4e28ba-2fa1-11d2-883f-0016d3cca427'

const m = vi.hoisted(() => ({
  calls: [] as string[],
  denied: new Set<string>(),
  gateSections: [] as string[],
  core: vi.fn(),
  results: {} as Record<string, unknown>,
  upserts: [] as { table: string; rows: unknown }[],
  redirect: vi.fn((url: string) => { throw new Error(`REDIRECT:${url}`) }),
  rpc: vi.fn(async (..._a: unknown[]): Promise<{ error: unknown }> => ({ error: null })),
  adminRpc: vi.fn(),
  inserts: [] as Record<string, unknown>[],
  notifyAccounting: vi.fn(),
  screening: vi.fn(),
}))

vi.mock('next/server', () => ({ after: (fn: () => void) => fn() }))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards: async () => [], notifyAfterIDOFWrite: vi.fn() }))
vi.mock('@/lib/idof/accounting-notify', () => ({ notifyAccountingAfterIdofWrite: m.notifyAccounting }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: m.redirect }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async (section: string) => {
    m.gateSections.push(section)
    return m.denied.has(section) ? { ok: false, error: `denied ${section}` } : { ok: true, access: { userId: 'user-1' } }
  }),
  requireAdminSectionEdit: vi.fn(async (section: string) => {
    m.gateSections.push(section)
    return m.denied.has(section) ? { ok: false, error: `denied ${section}` } : { ok: true, access: { userId: 'user-1' } }
  }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { detachment: { update: 'u' } } }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-20' }))
vi.mock('@/lib/detachments/resolve-location', () => ({ resolveLocation: vi.fn(async () => ({ lat: null, lng: null })) }))
vi.mock('@/lib/detachments/similar-names', () => ({ loadNameCandidates: vi.fn(async () => []), duplicateBlockError: vi.fn(() => null) }))
vi.mock('@/lib/screening/data', () => ({ upsertScreeningCriteriaFromForm: m.screening }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ admin: true, rpc: m.adminRpc })) }))
vi.mock('@/lib/mcdo-stores/classify-detachment', () => ({
  changeClassificationCore: vi.fn(async (...a: unknown[]) => { m.calls.push('classify'); return m.core(...a) }),
}))

// A chainable, awaitable query builder: the first verb (select / insert / update) decides which canned result it resolves to.
function builder(table: string) {
  let op = 'select'
  const b: Record<string, unknown> = {}
  let only: { column: string; values: unknown[] } | null = null
  const result = () => {
    if (op !== 'select') m.calls.push(`${table}.${op}`)
    const canned = (m.results[`${table}.${op}`] ?? { data: null, error: null }) as { data: unknown; error: unknown }
    if (!only || !Array.isArray(canned.data)) return canned
    const { column, values } = only
    return { ...canned, data: canned.data.filter((row: Record<string, unknown>) => values.includes(row[column])) }
  }
  for (const verb of ['select', 'insert', 'update'] as const) {
    b[verb] = (arg?: unknown) => {
      if (verb !== 'select' || op === 'select') op = verb
      if (verb === 'insert') m.inserts.push(arg as Record<string, unknown>)
      return b
    }
  }
  for (const f of ['eq', 'order', 'limit']) b[f] = () => b
  b.in = (column: string, values: unknown[]) => { only = { column, values }; return b }
  b.upsert = (rows: unknown) => { op = 'upsert'; m.upserts.push({ table, rows }); return b }
  b.single = async () => result()
  b.maybeSingle = async () => result()
  b.then = (res: (v: unknown) => unknown) => Promise.resolve(result()).then(res)
  return b
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (t: string) => builder(t),
    rpc: (...a: unknown[]) => m.rpc(...a),
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
  })),
}))

import { createDetachment, updateDetachment } from '../actions'
import { resolveLocation } from '@/lib/detachments/resolve-location'

// A first manhours line and one supervisor, which createDetachment requires for an active store.
const SETUP: Record<string, string> = {
  first_line_post_type: 'permanent', first_line_start_date: '2026-11-20', first_line_mon_ds_count: '2',
  supervisor_ids: 'sup-1', supervisor_positions: 'Supervisor',
}

function form(over: Record<string, string | null> = {}) {
  const fd = new FormData()
  const base: Record<string, string> = {
    name: 'Synthetic Post', city: 'Quezon City', area: 'NCR', status: 'single_post', reliever_ratio: '5:1', client_email_recipients: 'ops@example.com',
    client_id: MCDO, batch_id: '00000000-0000-4000-8000-0000000000b1', mcdo_store_type: 'franchise', mcdo_store_type_expected: '',
  }
  for (const [k, v] of Object.entries({ ...base, ...over })) if (v !== null) fd.set(k, v)
  return fd
}

beforeEach(() => {
  vi.clearAllMocks()
  m.calls.length = 0
  m.upserts.length = 0
  m.gateSections.length = 0
  m.denied.clear()
  m.core.mockResolvedValue({ ok: true, changed: true })
  m.inserts.length = 0
  m.rpc.mockResolvedValue({ error: null })
  m.screening.mockResolvedValue(undefined)
  m.adminRpc.mockResolvedValue({ data: [{ outcome: 'saved', id: 'idof-1', store_status: 'single_post', store_end_date: null }], error: null })
  m.results = {
    'detachments.select': { data: { name: 'Synthetic Post', client_id: 'other-client', status: 'single_post', start_date: null, end_date: null }, error: null },
    'detachments.update': { data: null, error: null },
    'detachments.insert': { data: { id: POST }, error: null },
    'detachment_supervisors.select': { data: [], error: null },
    'employees.select': { data: [{ id: 'sup-1', full_name: 'Synthetic Supervisor', employee_type: 'supervisor', status: 'on_duty' }], error: null },
    'mcdo_stores.select': { data: { store_code: '123' }, error: null },
  }
})

const coreArgs = () => m.core.mock.calls[0][1]

describe('updateDetachment — McDo store type', () => {
  it('Franchise on a McDo post changes classification once and writes the post', async () => {
    const r = await updateDetachment(POST, {}, form({ mcdo_store_type_expected: '' }))
    expect(r).toMatchObject({ ok: true })
    expect(m.core).toHaveBeenCalledTimes(1)
    expect(coreArgs()).toMatchObject({ detachmentId: POST, expected: null, to: 'franchise', reviewerId: 'user-1' })
    // Post write first, then the classification (the CAS must see the post's new client).
    expect(m.calls.filter((c) => c === 'detachments.update' || c === 'classify')).toEqual(['detachments.update', 'classify'])
  })

  it('forged Corporate from a clients-only editor is refused and nothing is written', async () => {
    m.denied.add('reports-sa')
    const r = await updateDetachment(POST, {}, form({ mcdo_store_type: 'corporate', mcdo_store_type_expected: 'franchise' }))
    expect(r).toEqual({ error: "You can't change the McDo store type: your access to McDo reconciliation is read-only." })
    expect(m.calls).toEqual([])
    expect(m.core).not.toHaveBeenCalled()
  })

  it('a user without reports-sa edit cannot save Franchise and the post is not written', async () => {
    m.denied.add('reports-sa')
    const r = await updateDetachment(POST, {}, form())
    expect(r).toEqual({ error: "You can't change the McDo store type: your access to McDo reconciliation is read-only." })
    expect(m.calls).toEqual([])
  })

  it('a stale form (expected differs) saves the post, changes no classification and says so', async () => {
    m.core.mockResolvedValue({ error: 'x', stale: true })
    const r = await updateDetachment(POST, {}, form())
    expect(m.calls).toContain('detachments.update')
    expect(r.ok).toBeUndefined()
    expect(r.error).toBe('Post saved, but the McDo store type was not changed: it changed since you opened the form. Reload and set it again.')
  })

  it("moving a post from another client to McDonald's with Franchise saves both", async () => {
    const r = await updateDetachment(POST, {}, form({ client_id: MCDO }))
    expect(r).toMatchObject({ ok: true })
    expect(m.calls.indexOf('detachments.update')).toBeLessThan(m.calls.indexOf('classify'))
  })

  it('a failed post update makes no classification call', async () => {
    m.results['detachments.update'] = { data: null, error: { message: 'boom' } }
    const r = await updateDetachment(POST, {}, form())
    expect(r.error).toBeTruthy()
    expect(m.core).not.toHaveBeenCalled()
  })

  it('an unchanged save makes no classification call', async () => {
    await updateDetachment(POST, {}, form({ mcdo_store_type: 'franchise', mcdo_store_type_expected: 'franchise' }))
    await updateDetachment(POST, {}, form({ mcdo_store_type: 'corporate', mcdo_store_type_expected: '' }))
    await updateDetachment(POST, {}, form({ mcdo_store_type: null, mcdo_store_type_expected: null }))
    expect(m.core).not.toHaveBeenCalled()
    expect(m.gateSections).not.toContain('reports-sa')
  })

  it('Corporate removes a franchise row but leaves a roving one', async () => {
    await updateDetachment(POST, {}, form({ mcdo_store_type: 'corporate', mcdo_store_type_expected: 'franchise' }))
    expect(m.core).toHaveBeenCalledTimes(1)
    expect(coreArgs()).toMatchObject({ expected: 'franchise', to: null })
    m.core.mockClear()
    await updateDetachment(POST, {}, form({ mcdo_store_type: 'corporate', mcdo_store_type_expected: 'roving' }))
    expect(m.core).not.toHaveBeenCalled()
  })

  it('a linked post is refused Franchise', async () => {
    m.core.mockResolvedValue({ error: 'x', linked: true })
    const r = await updateDetachment(POST, {}, form())
    expect(r.error).toBe('Post saved, but the McDo store type was not changed: the post is linked to store 123. Unlink it on Reconcile first.')
  })

  it("a non-McDonald's client ignores the field", async () => {
    m.denied.add('reports-sa')
    const r = await updateDetachment(POST, {}, form({ client_id: 'other-client' }))
    expect(r).toMatchObject({ ok: true })
    expect(m.core).not.toHaveBeenCalled()
    expect(m.gateSections).not.toContain('reports-sa')
  })

  it('Franchise over a roving post sends an empty seen list, and a non-empty roving list is refused with a Reconcile pointer', async () => {
    // Failure caught (#2776): no seenStoreIds meant no list check, so leaving roving silently deleted the post's whole roving store list.
    m.core.mockResolvedValue({ error: 'x', listChanged: true })
    const r = await updateDetachment(POST, {}, form({ mcdo_store_type_expected: 'roving' }))
    expect(coreArgs()).toMatchObject({ expected: 'roving', to: 'franchise', seenStoreIds: [] })
    expect(m.calls).toContain('detachments.update')
    expect(r.error).toBe('Post saved, but the McDo store type was not changed: this post is roving and has stores on its list. Change it on Reconcile, where you can see the list.')
  })

  it('an unexpected classification failure still saves the post and says to use Reconcile', async () => {
    m.core.mockResolvedValue({ error: 'Could not save. Please try again.' })
    const r = await updateDetachment(POST, {}, form())
    expect(r.error).toBe('Post saved, but the McDo store type could not be saved: set it on Reconcile.')
  })
})

describe('createDetachment — McDo store type', () => {
  it('Franchise on a new McDo post classifies it after the insert and then redirects', async () => {
    await expect(createDetachment({}, form(SETUP))).rejects.toThrow(`REDIRECT:/dashboard/admin/clients/detachments/${POST}?created=1`)
    expect(m.calls.filter((c) => c === 'detachments.insert' || c === 'classify')).toEqual(['detachments.insert', 'classify'])
  })

  it('a refused classification on create redirects to the new post with a nudge, never an error on the New form', async () => {
    // Failure caught: an error returned after the insert makes the user resubmit and create a second post.
    m.core.mockResolvedValue({ error: 'Could not save. Please try again.' })
    await expect(createDetachment({}, form(SETUP))).rejects.toThrow(`REDIRECT:/dashboard/admin/clients/detachments/${POST}?created=1&nudge=mcdo_store_type`)
  })

  it('a user without reports-sa edit cannot create a Franchise post and nothing is written', async () => {
    m.denied.add('reports-sa')
    const r = await createDetachment({}, form(SETUP))
    expect(r.error).toMatch(/read-only/)
    expect(m.calls).toEqual([])
  })
})

// An active store is only created with its first manhours line and a supervisor; a server action is its own endpoint.
describe('createDetachment — first manhours line and supervisors', () => {
  const create = (over: Record<string, string | null> = {}) => createDetachment({}, form({ ...SETUP, ...over }))
  const appended = (fd: FormData, rows: [string, string][]) => {
    for (const [id, position] of rows) { fd.append('supervisor_ids', id); fd.append('supervisor_positions', position) }
    return fd
  }
  const PAGE = `REDIRECT:/dashboard/admin/clients/detachments/${POST}?created=1`
  const nothingWritten = () => {
    expect(m.calls).toEqual([])
    expect(resolveLocation).not.toHaveBeenCalled()
    expect(m.adminRpc).not.toHaveBeenCalled()
    expect(m.rpc).not.toHaveBeenCalled()
  }

  // Failure caught: a store saved with no authorized manhours or nobody in charge, or one that can only half-save.
  it.each<[string, Record<string, string | null>, RegExp]>([
    ['no line at all', { first_line_post_type: null, first_line_start_date: null, first_line_mon_ds_count: null }, /Authorized Manhours tab: enter at least one guard count/],
    ['a line with every count 0', { first_line_mon_ds_count: '0' }, /Authorized Manhours tab: enter at least one guard count/],
    ['a line with no start date', { first_line_start_date: '' }, /Authorized Manhours tab: Pick a start date/],
    ['a temporary line with no close answer', { first_line_post_type: 'temporary', first_line_end_date: '2026-12-01' }, /close the store automatically/],
    ['no supervisor', { supervisor_ids: null }, /Supervisors tab: add at least one/],
    ['a supervisor without a position', { supervisor_positions: '' }, /Supervisors tab: choose a position/],
  ])('refuses %s before the geocode and before any write', async (_case, over, message) => {
    expect((await create(over)).error).toMatch(message)
    nothingWritten()
  })

  it('refuses a second Security Assistant employee, which the database trigger would reject after the insert', async () => {
    m.results['employees.select'] = { data: [{ id: 'sa-1', employee_type: 'sa' }, { id: 'sa-2', employee_type: 'sa' }], error: null }
    const fd = appended(form({ ...SETUP, supervisor_ids: null, supervisor_positions: null }), [['sa-1', 'Security Assistant'], ['sa-2', 'Supervisor']])
    expect((await createDetachment({}, fd)).error).toMatch(/only one Security Assistant/)
    expect(m.inserts).toEqual([])
  })

  // Failure caught: a valid roster refused because two relievers carry the same label (the database allows it).
  it('saves two people who share a Promotion Order Label', async () => {
    m.results['employees.select'] = { data: [{ id: 'sup-1', status: 'on_duty' }, { id: 'sup-2', status: 'on_duty' }], error: null }
    const fd = appended(form({ ...SETUP, supervisor_ids: null, supervisor_positions: null }), [['sup-1', 'Supervisor Reliever'], ['sup-2', 'Supervisor Reliever']])
    fd.append('supervisor_labels', 'SIC Reliever')
    fd.append('supervisor_labels', 'SIC Reliever')
    await expect(createDetachment({}, fd)).rejects.toThrow(PAGE)
    expect((m.rpc.mock.calls[0][1] as { p_rows: unknown[] }).p_rows).toHaveLength(2)
  })

  // Failure caught: a form left open while the person left creates a store whose only supervisor the tab hides.
  it.each<[string, unknown[], RegExp]>([
    ['is marked permanently out', [{ id: 'sup-1', full_name: 'Synthetic Gone', employee_type: 'supervisor', status: 'resigned' }], /Supervisors tab: Synthetic Gone is marked permanently out/],
    ['is not in the reply', [], /Supervisors tab: could not check the people you picked/],
  ])('refuses the only picked person when they %s, before any write', async (_case, data, message) => {
    m.results['employees.select'] = { data, error: null }
    expect((await create()).error).toMatch(message)
    nothingWritten()
  })

  // Failure caught: a Start Date (one per person, across every store) written for someone who was never assigned.
  it('leaves Start Dates unwritten and names them when the supervisors did not save', async () => {
    m.rpc.mockResolvedValue({ error: { message: 'boom' } })
    await expect(create({ supervisor_start_dates: '2026-11-20' })).rejects.toThrow(`${PAGE}&nudge=supervisors,start_dates&tab=supervisors`)
    expect(m.upserts).toEqual([])
  })

  // Failure caught: with the comparison read failed, a cleared date looks unchanged and is reported as saved.
  it('names the Start Dates when the stored ones cannot be read', async () => {
    m.results['supervisor_profiles.select'] = { data: null, error: { message: 'boom' } }
    await expect(create()).rejects.toThrow(`${PAGE}&nudge=start_dates&tab=supervisors`)
    expect(m.upserts).toEqual([])
  })

  it('a terminated (historical) store needs neither and saves neither', async () => {
    await expect(createDetachment({}, form({ status: 'terminated', end_date: '2026-11-01' }))).rejects.toThrow(PAGE)
    expect(m.adminRpc).not.toHaveBeenCalled()
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('saves the line as the acting admin with its hooks, keeping its dates and remarks apart from the detachment\'s', async () => {
    await expect(create({ start_date: '2026-01-05', remarks: 'Store note', first_line_start_date: '2026-03-01', first_line_remarks: 'Line note' }))
      .rejects.toThrow(PAGE)
    expect(m.inserts[0]).toMatchObject({ start_date: '2026-01-05', remarks: 'Store note' })
    expect(Object.keys(m.inserts[0]).filter((k) => k.startsWith('first_line'))).toEqual([])
    expect(m.adminRpc).toHaveBeenCalledWith('save_idof_entry', expect.objectContaining({
      p_op: 'insert', p_detachment_id: POST, p_actor: 'user-1',
      p_row: expect.objectContaining({ request_type: 'increase', post_assignment: 'General', start_date: '2026-03-01', end_date: null, remarks: 'Line note', mon_ds_count: 2 }),
    }))
    expect(m.notifyAccounting).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ idofId: 'idof-1', op: 'create' }))
    expect(m.rpc).toHaveBeenCalledWith('sync_detachment_supervisors', expect.objectContaining({ p_detachment_id: POST }))
  })

  // Failure caught: an error after the insert makes the admin press Save again and create a second detachment.
  it('every step that fails after the insert is named on the new page, never returned as an error', async () => {
    m.adminRpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'boom' } })
    m.rpc.mockResolvedValue({ error: { message: 'boom' } })
    m.screening.mockRejectedValue(new Error('boom'))
    // A blank posted Start Date is a cleared one, so it is named too.
    await expect(create()).rejects.toThrow(`${PAGE}&nudge=idof_line,supervisors,start_dates,screening&tab=manhours`)
    m.adminRpc.mockResolvedValue({ data: [{ outcome: 'saved', id: 'idof-1' }], error: null })
    await expect(create()).rejects.toThrow(`${PAGE}&nudge=supervisors,start_dates,screening&tab=supervisors`)
  })
})

// #3487: the Supervisors tab loads lazily, so a save from Basic Info never posts the roster inputs. sync_detachment_supervisors is a
// wipe-and-replace; running it with nothing posted deleted every supervisor and SA of the post.
describe('updateDetachment — supervisors roster save-guard (#3487)', () => {
  const syncCalls = () => m.rpc.mock.calls.filter((c) => c[0] === 'sync_detachment_supervisors')

  it('a save without the Supervisors tab marker leaves the roster untouched', async () => {
    const r = await updateDetachment(POST, {}, form())
    expect(r).toMatchObject({ ok: true })
    expect(syncCalls()).toHaveLength(0)
  })

  it('a save with the tab loaded and zero rows still replaces the roster with an empty one', async () => {
    const r = await updateDetachment(POST, {}, form({ supervisors_loaded: '1' }))
    expect(r).toMatchObject({ ok: true })
    expect(syncCalls()).toHaveLength(1)
    expect(syncCalls()[0][1]).toMatchObject({ p_detachment_id: POST, p_rows: [] })
  })
})

// #452: a form left open while someone was marked permanently out (their assignment is removed by a DB trigger) must not
// put them back on the roster when it is saved.
describe('updateDetachment — stale roster save (#452)', () => {
  const [GONE, STAYS, NEW] = ['gone-1', 'stays-1', 'new-1']
  const syncedIds = () => m.rpc.mock.calls
    .filter((c) => c[0] === 'sync_detachment_supervisors')
    .flatMap((c) => (c[1] as { p_rows: { employee_id: string }[] }).p_rows.map((r) => r.employee_id))
  const onRoster = (employee_id: string, status: string) =>
    ({ employee_id, position: null, shift: null, promotion_order_label: null, employees: { status } })
  function rosterForm(ids: string[]) {
    const fd = form({ supervisors_loaded: '1' })
    for (const id of ids) {
      fd.append('supervisor_ids', id)
      fd.append('supervisor_start_dates', '2026-01-05')
    }
    return fd
  }

  it('does not put back someone marked out since the form loaded, and says so', async () => {
    m.results['detachment_supervisors.select'] = { data: [onRoster(STAYS, 'on_duty')], error: null }
    m.results['employees.select'] = { data: [{ id: GONE, full_name: 'Synthetic Gone', status: 'resigned' }], error: null }
    const r = await updateDetachment(POST, {}, rosterForm([GONE, STAYS]))
    expect(syncedIds()).toEqual([STAYS])
    expect(r).toMatchObject({
      ok: true,
      warning: "Synthetic Gone is marked permanently out, so they were not put back on this store's Supervisors list. Reload the page to see the current list.",
    })
    const written = m.upserts.flatMap((u) => (u.rows as { employee_id: string }[]).map((row) => row.employee_id))
    expect(written).toEqual([STAYS])
  })

  it('keeps permanently-out people still on the roster and saves a newly added active one', async () => {
    m.results['detachment_supervisors.select'] = { data: [onRoster(GONE, 'resigned'), onRoster(STAYS, 'dismissed')], error: null }
    m.results['employees.select'] = {
      data: [{ id: STAYS, full_name: 'Synthetic Stays', status: 'dismissed' }, { id: NEW, full_name: 'Synthetic New', status: 'on_duty' }],
      error: null,
    }
    const r = await updateDetachment(POST, {}, rosterForm([STAYS, NEW]))
    expect(syncedIds()).toEqual([STAYS, NEW, GONE])
    expect(r).toMatchObject({ ok: true })
    expect(r.warning).toBeUndefined()
  })

  // A network failure can resolve with no error and no (or too few) rows: read as "nobody is out", it writes them back.
  it.each([
    ['a null employees reply', 'employees.select', null],
    ['a short employees reply', 'employees.select', [{ id: NEW, full_name: 'Synthetic New', status: 'on_duty' }]],
    ['a null current-roster reply', 'detachment_supervisors.select', null],
  ])('writes nothing about the roster on %s without an error', async (_case, read, data) => {
    m.results['employees.select'] = {
      data: [{ id: GONE, full_name: 'Synthetic Gone', status: 'on_duty' }, { id: NEW, full_name: 'Synthetic New', status: 'on_duty' }],
      error: null,
    }
    m.results[read] = { data, error: null }
    const r = await updateDetachment(POST, {}, rosterForm([GONE, NEW]))
    expect(r.error).toBe('Detachment details were saved, but the supervisor assignments could not be verified and were NOT changed. Please save again.')
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.upserts).toEqual([])
  })

  // Failure caught: the edit page says "Saved" while the typed Start Dates were never written.
  it('says so when the Start Dates could not be saved', async () => {
    m.results['detachment_supervisors.select'] = { data: [onRoster(STAYS, 'on_duty')], error: null }
    m.results['supervisor_profiles.select'] = { data: null, error: { message: 'boom' } }
    const r = await updateDetachment(POST, {}, rosterForm([STAYS]))
    expect(r.error).toBe("Detachment saved, but the supervisors' Start Dates could not be saved. Please save again.")
    expect(m.upserts).toEqual([])
    expect(m.screening).toHaveBeenCalled()
  })

  it('changes no assignment when the added people cannot be checked', async () => {
    m.results['employees.select'] = { data: null, error: { message: 'boom' } }
    const r = await updateDetachment(POST, {}, rosterForm([NEW]))
    expect(r.error).toBe('Detachment details were saved, but the supervisor assignments could not be verified and were NOT changed. Please save again.')
    expect(syncedIds()).toEqual([])
    expect(m.rpc).not.toHaveBeenCalled()
  })
})

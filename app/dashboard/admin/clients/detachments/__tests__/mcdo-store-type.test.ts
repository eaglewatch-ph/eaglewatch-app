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
  updates: [] as Record<string, unknown>[],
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
// The stored row, contact fields included, is read with the server's client.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    admin: true,
    rpc: m.adminRpc,
    from: (table: string) => {
      if (table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
      return { select: () => ({ eq: () => ({ single: async () => m.results['detachments.select'] }) }) }
    },
  })),
}))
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
    // A plain read of the post is not served here (the server's client fake has it); a write's returned row still is.
    else if (table === 'detachments') return { data: null, error: { message: 'unexpected read of detachments on the login client' } }
    const canned = (m.results[`${table}.${op}`] ?? { data: null, error: null }) as { data: unknown; error: unknown }
    if (!only || !Array.isArray(canned.data)) return canned
    const { column, values } = only
    return { ...canned, data: canned.data.filter((row: Record<string, unknown>) => values.includes(row[column])) }
  }
  for (const verb of ['select', 'insert', 'update'] as const) {
    b[verb] = (arg?: unknown) => {
      if (verb !== 'select' || op === 'select') op = verb
      if (verb === 'insert') m.inserts.push(arg as Record<string, unknown>)
      if (verb === 'update') m.updates.push(arg as Record<string, unknown>)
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
import { logAuditEvent } from '@/lib/audit-log'
import { readRequirementValues } from '@/lib/client-requirements/parse'
import { openedFormValues } from '@/lib/detachments/opened-values'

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
    requirements_opened: JSON.stringify(readRequirementValues(() => null)),
    // The edit form opened on the stored row.
    detachment_opened: JSON.stringify(openedFormValues((m.results['detachments.select'] as { data: Record<string, unknown> }).data, null)),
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
  m.updates.length = 0
  m.rpc.mockResolvedValue({ error: null })
  m.screening.mockResolvedValue(undefined)
  m.adminRpc.mockResolvedValue({ data: [{ outcome: 'saved', id: 'idof-1', store_status: 'single_post', store_end_date: null }], error: null })
  m.results = {
    'detachments.select': { data: { name: 'Synthetic Post', area: 'NCR', client_id: 'other-client', status: 'single_post', start_date: null, end_date: null }, error: null },
    'detachments.update': { data: [{ id: POST }], error: null },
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

  it('a store type set on a post that another editor moved to another company is not saved, and the form says so', async () => {
    // The form opened while the post was still McDonald's; the stored row is 'other-client' by now.
    const stored = (m.results['detachments.select'] as { data: Record<string, unknown> }).data
    const r = await updateDetachment(POST, {}, form({ detachment_opened: JSON.stringify(openedFormValues({ ...stored, client_id: MCDO }, null)) }))
    expect(m.core).not.toHaveBeenCalled()
    expect(m.updates.every((u) => !('client_id' in u))).toBe(true)
    expect(r.error).toBe('Post saved, but the McDo store type was not changed: the post moved to another company since you opened the form. Reload to see it.')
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

  // By position too: the per-person save refuses a second one, and the first list must not get past it.
  it.each([
    ['employee type', 'sa', 'Supervisor'],
    ['position', 'supervisor', 'Security Assistant'],
  ])('refuses a second Security Assistant by %s before any write', async (_by, type, secondPosition) => {
    m.results['employees.select'] = { data: [{ id: 'sa-1', employee_type: type }, { id: 'sa-2', employee_type: type }], error: null }
    const fd = appended(form({ ...SETUP, supervisor_ids: null, supervisor_positions: null }), [['sa-1', 'Security Assistant'], ['sa-2', secondPosition]])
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

  const DEADLOCK = { code: '40P01', message: 'deadlock detected' }
  // Failure caught: a list the database ended as a deadlock (rolled back whole) is reported as not saved though a second try saves it.
  it.each<[string, { code: string; message: string }[], number, string]>([
    ['one deadlock: tried again, saved', [DEADLOCK], 2, PAGE],
    ['a deadlock on every try: named as not saved', [DEADLOCK, DEADLOCK, DEADLOCK], 3, `${PAGE}&nudge=supervisors,start_dates&tab=supervisors`],
    ['a refusal: not tried again', [{ code: 'EWT01', message: 'refused' }], 1, `${PAGE}&nudge=supervisors,start_dates&tab=supervisors`],
  ])('the supervisor list, %s', async (_case, errors, tries, url) => {
    const left = [...errors]
    m.rpc.mockImplementation(async (...a: unknown[]) => ({ error: a[0] === 'sync_detachment_supervisors' ? left.shift() ?? null : null }))
    await expect(create()).rejects.toThrow(new Error(url))
    expect(m.rpc.mock.calls.filter((c) => c[0] === 'sync_detachment_supervisors')).toHaveLength(tries)
  })

  // Failure caught: with the comparison read failed, a cleared date looks unchanged and is reported as saved.
  // "Supervisor since" is one date per person across every store: it goes with the date the form showed, and a blank one is
  // not sent. Failure caught: an old form undoing a date set elsewhere, or a blank row clearing one.
  const sinceCalls = () => m.rpc.mock.calls.filter((c) => c[0] === 'set_supervisor_since').map((c) => c[1])

  it.each<[string, string, string, unknown]>([
    ['a new date, with the one the form showed', '2026-11-20', '2020-01-05', [{ employee_id: 'sup-1', expected: '2020-01-05', date: '2026-11-20' }]],
    ['a first date', '2026-11-20', '', [{ employee_id: 'sup-1', expected: null, date: '2026-11-20' }]],
    ['a blank date', '', '2020-01-05', null],
    ['an unchanged date', '2020-01-05', '2020-01-05', null],
  ])('saves %s', async (_case, date, shown, rows) => {
    m.rpc.mockImplementation(async (...a: unknown[]) =>
      (a[0] === 'set_supervisor_since' ? { data: [{ employee_id: 'sup-1', result: 'saved' }], error: null } : { error: null }) as never)
    await expect(create({ supervisor_start_dates: date, supervisor_since_expected: shown })).rejects.toThrow('REDIRECT:')
    expect(m.redirect.mock.calls[0][0]).not.toContain('start_dates')
    expect(sinceCalls()).toEqual(rows ? [{ p_rows: rows }] : [])
    expect(m.upserts).toEqual([])
  })

  it.each<[string, unknown]>([
    ['the date changed elsewhere meanwhile', { data: [{ employee_id: 'sup-1', result: 'stale' }], error: null }],
    ['the write fails', { data: null, error: { message: 'boom' } }],
  ])('names the Start Dates when %s', async (_case, answer) => {
    m.rpc.mockImplementation(async (...a: unknown[]) => (a[0] === 'set_supervisor_since' ? answer : { error: null }) as never)
    await expect(create({ supervisor_start_dates: '2026-11-20' })).rejects.toThrow(`${PAGE}&nudge=start_dates&tab=supervisors`)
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

// The Supervisors tab saves per person. A form opened before that still posts its whole roster, and answering "Saved" would drop
// those changes without a word.
describe('updateDetachment — a form that posts a roster is refused', () => {
  it.each<[string, string[]]>([['with people', ['sup-1']], ['emptied', []]])('writes nothing (%s)', async (_case, ids) => {
    const fd = form({ supervisors_loaded: '1' })
    for (const id of ids) fd.append('supervisor_ids', id)
    expect(await updateDetachment(POST, {}, fd)).toEqual({ error: 'This page is out of date. Nothing was saved. Reload the page and try again.' })
    expect(m.calls).toEqual([])
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.screening).not.toHaveBeenCalled()
  })
})

// The day-off is saved on its own, so a Save Detachment that does not post it must not blank it.
describe('updateDetachment — supervisor day-off', () => {
  it.each<[string, string | null]>([['not posted', null], ['posted by an old form', 'friday']])('is never written or logged (%s)', async (_case, posted) => {
    m.results['detachments.select'] = {
      data: { name: 'Synthetic Post', area: 'NCR', client_id: MCDO, status: 'single_post', start_date: null, end_date: null, supervisor_day_off: ['monday'] },
      error: null,
    }
    expect(await updateDetachment(POST, {}, form({ supervisor_day_off: posted }))).toMatchObject({ ok: true })
    expect(m.updates.length).toBeGreaterThan(0)
    for (const written of m.updates) expect(written).not.toHaveProperty('supervisor_day_off')
    const logged = vi.mocked(logAuditEvent).mock.calls.flatMap((c) => (c[0] as unknown as { metadata: { fields: string[] } }).metadata.fields)
    expect(logged.length).toBeGreaterThan(0)
    expect(logged).not.toContain('supervisor_day_off')
  })
})

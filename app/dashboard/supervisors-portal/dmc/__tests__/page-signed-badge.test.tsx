// Supervisor DMC page "DMC signed" badge (#2540). Since sa_dmc_print the session read of dmc_documents only
// admits a viewer through dmc_viewer_detachment_ids(). The portal's own gate (detachment_supervisors rows of the
// resolved employee) can admit a viewer that helper does not: a login linked to two primary employee rows (the
// portal takes the lowest id, the helper picks none). Such a supervisor read nothing and saw "DMC not signed"
// for a signed DMC. The badge now reads the status with the service client, for a detachment the portal's own
// access check admitted, and (non-admin) only a row of the store's CURRENT client, as the policy does.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

type Json = Record<string, any>

const state = vi.hoisted(() => ({
  access: { detachmentIds: ['det-1'], detachments: [] as Json[], supervisors: [] as Json[], isAdmin: false, isSupervisor: true, userId: 'u-1' },
  /** Rows per table, as the session client and as the service client see them. */
  session: {} as Record<string, Json[]>,
  admin: {} as Record<string, Json[]>,
  /** `session:table` / `admin:table` reads that fail. */
  errors: [] as string[],
  reads: [] as { db: string; table: string; select: string; eqs: Json; ins: Json }[],
  pool: [] as Json[],
  darError: null as string | null,
  /** The DAR-owned dates per site, as loadDarContext returns them. */
  darOwned: new Map<string, Set<string>>(),
  suggestions: {} as Json,
  /** Sound-offs at every site, as the service-role anchor read returns them (no site). */
  anchorRows: [] as Json[],
  /** The props the page handed the grid. */
  pivot: null as Json | null,
  /** What the page asked darAmendableDates. */
  amendArgs: null as Json | null,
  /** Runs before a paged read answers. */
  onRead: null as ((db: string, table: string) => Promise<void> | void) | null,
}))

vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: async () => state.access }))
// No admin access rights (null); the pure checks stay real.
vi.mock('@/lib/admin-rbac/access', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/admin-rbac/access')>(), getAdminAccess: async () => null,
}))
// Saturday 2026-12-05, noon in Manila.
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestTodayPHT: () => '2026-12-05',
  getRequestNow: () => Date.parse('2026-12-05T12:00:00+08:00'),
}))
// The grid renders each site's chip in its header row; the stand-in renders the same chips, tagged with their site.
vi.mock('@/components/reports/dmc/DtrPivotTable', async () => {
  const { default: DmcSiteChip } = await import('@/components/reports/dmc/DmcSiteChip')
  return {
    default: (p: Json) => {
      state.pivot = p
      return (
        <div data-testid="pivot">
          {p.detachmentBlocks.map((b: Json) => <div key={b.detachmentId} data-site={b.detachmentId}><DmcSiteChip status={b.dmcStatus} /></div>)}
        </div>
      )
    },
  }
})
vi.mock('@/lib/dmc/guard-pool', () => ({ loadDmcGuardPool: async () => state.pool }))
vi.mock('@/lib/dmc/dar-context', () => ({ loadDarContext: async () => ({ error: state.darError, ownedByDet: state.darOwned }) }))
vi.mock('@/lib/dmc/load-soundoff-anchor-rows', async (importOriginal) => ({
  // The late-End reads stay real, over the clients below.
  ...await importOriginal<typeof import('@/lib/dmc/load-soundoff-anchor-rows')>(),
  loadSoundoffAnchorRows: async (guardIds: string[]) => {
    if (guardIds.length && state.errors.includes('admin:guard_soundoffs')) throw new Error('boom')
    return state.anchorRows.filter((r) => guardIds.includes(r.guard_id))
  },
}))
vi.mock('@/lib/dmc/decorate-dar-blocks', () => ({
  decorateDarBlocks: ({ blocks }: { blocks: Json[] }) => {
    for (const b of blocks) b.dar = { suggestions: state.suggestions }
    return { darConflictCount: 0 }
  },
  joinDarNotices: () => null,
}))
vi.mock('@/lib/dar-scope', () => ({
  darAmendableDates: async (_client: unknown, args: Json) => { state.amendArgs = args; return { byDetachment: new Map(), error: null } },
}))

/** A query over the rows above. A filter on a column a row does not carry keeps the row. */
function chain(db: 'session' | 'admin', table: string) {
  const read = { db, table, select: '', eqs: {} as Json, ins: {} as Json }
  const filters: ((r: Json) => boolean)[] = []
  const b: Json = {}
  const when = (col: string, test: (v: any) => boolean) => { filters.push((r) => !(col in r) || test(r[col])); return b }
  for (const m of ['not', 'order', 'limit']) b[m] = () => b
  // Only the own-record form (lib/auth-link.ts aliasMatchOr) bites; any other `or` keeps every row.
  b.or = (expr: string) => {
    const login = /^user_id\.eq\.([^,]+),linked_user_ids\.cs\./.exec(expr)?.[1]
    if (login) filters.push((r) => r.user_id === login || !!r.linked_user_ids?.includes(login))
    return b
  }
  b.select = (s: string) => { read.select = s; state.reads.push(read); return b }
  b.eq = (col: string, val: unknown) => { read.eqs[col] = val; return when(col, (v) => v === val) }
  b.in = (col: string, vals: unknown[]) => { read.ins[col] = vals; return when(col, (v) => vals.includes(v)) }
  b.is = (col: string, val: unknown) => when(col, (v) => v === val)
  b.gt = (col: string, val: string) => when(col, (v) => v > val)
  b.gte = (col: string, val: string) => when(col, (v) => v >= val)
  b.lte = (col: string, val: string) => when(col, (v) => v <= val)
  const result = () => state.errors.includes(`${db}:${table}`)
    ? { data: null as Json[] | null, error: { message: 'boom' }, status: 500 }
    : { data: (state[db][table] ?? []).filter((r) => filters.every((f) => f(r))), error: null, status: 200 }
  b.range = async (from: number, to: number) => { await state.onRead?.(db, table); const r = result(); return { ...r, data: r.data?.slice(from, to + 1) ?? null } }
  b.maybeSingle = async () => { const r = result(); return { ...r, data: r.data?.[0] ?? null } }
  b.then = (resolve: (v: unknown) => void) => resolve(result())
  return b
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (table: string) => chain('session', table) }) }))
// The signed-in viewer's own-employee lookup is irrelevant here; a previewed officer's stays real.
vi.mock('@/lib/dtr/own-record', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/dtr/own-record')>(), viewerOwnEmployeeIds: async () => [],
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true, createAdminClient: () => ({ from: (table: string) => chain('admin', table) }),
}))

import SupervisorDmcPage from '../page'

async function render(search: Json) {
  const el: any = await SupervisorDmcPage({ searchParams: Promise.resolve(search) })
  // The page wraps DmcContent in <Suspense>; renderToStaticMarkup cannot suspend, so call it directly.
  const content = el.props?.children
  if (content && typeof content.type === 'function') return renderToStaticMarkup(await content.type(content.props))
  return renderToStaticMarkup(el)
}

const PERIOD = { batch_id: 'b-1', period_code: '2026-12A', start_date: '2026-12-01', end_date: '2026-12-15' }
/** The identity a saved DMC carries for PERIOD. */
const DOC_PERIOD = { period_code: PERIOD.period_code, period_start: PERIOD.start_date, period_end: PERIOD.end_date }
const SITE = {
  id: 'det-1', name: 'Site 1', batch_id: 'b-1', client_id: 'c-1', status: 'operational', start_date: null,
  ds_count: 2, ns_count: 1, duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null,
}
const serviceReads = () => state.reads.filter((r) => r.db === 'admin')
const dmcDoc = (doc: Json) => { state.admin.dmc_documents = [{ detachment_id: 'det-1', ...DOC_PERIOD, ...doc }] }

beforeEach(() => {
  state.access = { detachmentIds: ['det-1'], detachments: [], supervisors: [], isAdmin: false, isSupervisor: true, userId: 'u-1' }
  state.session = { detachments: [SITE], payroll_periods: [PERIOD] }
  state.admin = {}
  state.errors = []
  state.reads = []
  state.pool = []
  state.darError = null
  state.darOwned = new Map()
  state.suggestions = {}
  state.anchorRows = []
  state.pivot = null
  state.amendArgs = null
  state.onRead = null
})

describe('supervisor DMC page — signed badge', () => {
  it('a supervisor the portal admits but whose session read of dmc_documents returns nothing (RLS helper resolves no store) still sees "DMC signed" for a signed DMC', async () => {
    // RLS: dmc_viewer_detachment_ids() does not include this store, so the session client sees no row.
    dmcDoc({ signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet', client_id: 'c-1', detachments: { client_id: 'c-1' } })
    const html = await render({ det: 'det-1' })
    expect(html).toContain('DMC signed')
    expect(html).not.toContain('DMC not signed')
    expect(html).toContain('(wet)')
    // Only the status fields (plus client_id for the current-client check), for the shown detachment, never the document itself.
    expect(serviceReads()).toEqual([
      {
        db: 'admin', table: 'dmc_documents',
        select: 'detachment_id, period_code, period_start, period_end, signed_at, sign_method, client_id, detachments!detachment_id(client_id)',
        ins: { detachment_id: ['det-1'], period_code: ['2026-12A'] }, eqs: expect.objectContaining({ period_type: 'payroll' }),
      },
    ])
    expect(state.reads.filter((r) => r.db === 'session' && r.table === 'dmc_documents')).toEqual([])
  })

  it('a non-admin never sees a signed status of a PREVIOUS client of a store that moved clients', async () => {
    dmcDoc({ signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet', client_id: 'c-old', detachments: { client_id: 'c-new' } })
    const html = await render({ det: 'det-1' })
    expect(html).not.toContain('DMC signed')
    expect(html).not.toContain('DMC not signed')
    expect(html).not.toContain('(wet)')
  })

  // The store's current client comes back IN the status query (same statement as the policy's own check). If it cannot
  // be established the viewer must not be told "not signed" (a signed row compared with an unknown client).
  it('a non-admin whose row comes back without the store\'s current client sees "DMC status unavailable", never "not signed"', async () => {
    dmcDoc({ signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet', client_id: 'c-1' })
    const html = await render({ det: 'det-1' })
    expect(html).toContain('DMC status unavailable')
    expect(html).not.toContain('DMC not signed')
  })

  it('a failed status read shows a neutral "DMC status unavailable", never "DMC not signed", and the chart still renders', async () => {
    state.errors = ['admin:dmc_documents']
    const html = await render({ det: 'det-1' })
    expect(html).toContain('DMC status unavailable')
    expect(html).not.toContain('DMC not signed')
    expect(html).toContain('data-testid="pivot"')
  })

  it('shows one chip per site with a document, and none for a site without one', async () => {
    state.access = { ...state.access, detachmentIds: ['det-1', 'det-2', 'det-3'] }
    state.session.detachments = [SITE, { ...SITE, id: 'det-2', name: 'Site 2' }, { ...SITE, id: 'det-3', name: 'Site 3' }]
    state.admin.dmc_documents = [
      { detachment_id: 'det-2', ...DOC_PERIOD, signed_at: null, sign_method: null, client_id: 'c-1', detachments: { client_id: 'c-1' } },
      { detachment_id: 'det-3', ...DOC_PERIOD, signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet', client_id: 'c-1', detachments: { client_id: 'c-1' } },
    ]
    await render({})
    expect(state.pivot!.detachmentBlocks.map((b: Json) => [b.detachmentId, b.dmcStatus?.state])).toEqual([
      ['det-1', undefined], ['det-2', 'unsigned'], ['det-3', 'signed'],
    ])
    expect(serviceReads().filter((r) => r.table === 'dmc_documents')).toHaveLength(1)
  })

  // Period codes are unique per batch only, and an admin can move a period's dates with its code kept.
  it('judges each site by its own batch\'s period and dates, never by the period code alone', async () => {
    const ids = ['det-1', 'det-2', 'det-3', 'det-4']
    state.access = { ...state.access, detachmentIds: ids }
    state.session.detachments = ids.map((id, i) => ({ ...SITE, id, name: `Site ${i + 1}`, batch_id: `b-${i + 1}` }))
    state.session.payroll_periods = [
      PERIOD,
      // Another cut-off schedule, its own code.
      { batch_id: 'b-2', period_code: 'B2-CODE', start_date: '2026-11-28', end_date: '2026-12-15' },
      // Same code as batch 1, other dates: does not hold the period shown.
      { ...PERIOD, batch_id: 'b-3', start_date: '2026-11-26', end_date: '2026-12-10' },
      { ...PERIOD, batch_id: 'b-4' },
    ]
    const signed = { signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet', client_id: 'c-1', detachments: { client_id: 'c-1' } }
    state.admin.dmc_documents = [
      { detachment_id: 'det-1', ...DOC_PERIOD, ...signed },
      { detachment_id: 'det-2', period_code: 'B2-CODE', period_start: '2026-11-28', period_end: '2026-12-15', ...signed },
      { detachment_id: 'det-3', ...DOC_PERIOD, period_start: '2026-11-26', period_end: '2026-12-10', ...signed },
      // Saved before batch 4's period dates moved.
      { detachment_id: 'det-4', ...DOC_PERIOD, period_end: '2026-12-14', ...signed },
    ]
    await render({ periodStart: '2026-12-01', periodEnd: '2026-12-15' })
    expect(state.pivot!.detachmentBlocks.map((b: Json) => [b.detachmentId, b.dmcStatus?.state])).toEqual([
      ['det-1', 'signed'], ['det-2', 'signed'], ['det-3', undefined], ['det-4', undefined],
    ])
  })

  it('a detachment outside access.detachmentIds is denied and triggers no service-client read', async () => {
    dmcDoc({ signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet' })
    const html = await render({ det: 'det-other' })
    expect(html).toContain('Access denied')
    expect(serviceReads()).toEqual([])
  })
})

// The header's "See it as they do" (?view=<employee id>) kept the admin's own controls, closed period included (#614).
describe('supervisor DMC page — an admin previewing a supervisor', () => {
  const OFFICER = '11111111-2222-4333-8444-555555555555'
  const period = { periodStart: '2026-12-01', periodEnd: '2026-12-15' }
  beforeEach(() => {
    state.access = {
      ...state.access, isAdmin: true, isSupervisor: false, detachmentIds: ['det-1', 'det-2', 'det-3'],
      supervisors: [{ id: OFFICER, fullName: 'Officer One', employeeType: 'sa', detachmentIds: ['det-1', 'det-2'] }],
    }
    state.session.payroll_periods = [{ ...PERIOD, status: 'closed' }]
  })

  it('locks the closed period and judges the buttons as the officer', async () => {
    await render({ view: OFFICER, det: 'det-1', ...period })
    expect(state.pivot!.periodLocked).toBe(true)
    expect(state.pivot!.isAdmin).toBe(false)
    expect(state.pivot!.viewer).toMatchObject({ isAdmin: false, saDetachmentIds: ['det-1', 'det-2'], ownEmployeeIds: [OFFICER] })
  })

  const LINKED = '22222222-2222-4333-8444-555555555555'
  const EARLIER = '33333333-2222-4333-8444-555555555555'
  const officerRows = () => [
    { id: OFFICER, user_id: 'u-officer', linked_user_ids: ['u-earlier'] },
    { id: LINKED, user_id: null, linked_user_ids: ['u-officer'] },
    { id: EARLIER, user_id: 'u-earlier', linked_user_ids: null },
    { id: '44444444-2222-4333-8444-555555555555', user_id: 'u-other', linked_user_ids: [] },
  ]

  // Failure: write and confirm buttons, or missing DAR dates, on the officer's second record in the preview.
  it('counts every employee record of the officer\'s account as their own', async () => {
    state.admin.employees = officerRows()
    await render({ view: OFFICER, det: 'det-1', ...period })
    expect(state.pivot!.viewer.ownEmployeeIds).toEqual([OFFICER, LINKED, EARLIER])
    expect(state.amendArgs!.previewAs.employeeIds).toEqual([OFFICER, LINKED, EARLIER])
  })

  // Failure: a failed lookup leaving the preview with no own record at all.
  it('keeps the picked record as the officer\'s own when their records cannot be read', async () => {
    state.admin.employees = officerRows()
    state.errors = ['admin:employees']
    await render({ view: OFFICER, det: 'det-1', ...period })
    expect(state.pivot!.viewer.ownEmployeeIds).toEqual([OFFICER])
  })

  it('keeps the admin\'s own controls when the admin only picks the supervisor', async () => {
    await render({ sup: OFFICER, ...period })
    expect(state.pivot!.isAdmin).toBe(true)
  })

  // resolveDarConflict judges the real admin: a Resolve button without Manhour edit would only be refused.
  it('offers no Resolve in a preview to an admin without Manhour edit', async () => {
    await render({ view: OFFICER, ...period })
    expect(state.pivot!.canResolveConflicts).toBe(false)
  })
})

describe('supervisor DMC page — filled vs required', () => {
  it('a site with saved counts and no permanent IDOF rows gets its real authorization, and only finished shifts are judged', async () => {
    await render({ det: 'det-1', periodStart: '2026-12-01', periodEnd: '2026-12-15' })
    const block = state.pivot!.detachmentBlocks[0]
    expect(block.authByDate['2026-12-01']).toEqual({ ds: 2, ns: 1 })
    expect(block.filled.hasAuthorization).toBe(true)
    // Yesterday's shifts are over; today's day shift (no end time) is not.
    expect(block.filled.finished['2026-12-04']).toEqual({ ds: true, ns: true })
    expect(block.filled.finished['2026-12-05']).toEqual({ ds: false, ns: false })
  })
})

describe('supervisor DMC page — a DAR-owned date is judged only once its DAR is submitted', () => {
  const current = { det: 'det-1', periodStart: '2026-12-01', periodEnd: '2026-12-15' }
  const line = (work_date: string) => ({ detachment_id: 'det-1', work_date, guard_id: 'other', draft_or_submitted: 'submitted' })
  const held = () => state.pivot!.detachmentBlocks[0].filled.darHold
  const rosterGuard = { id: 'g-1', fullName: 'Guard One', detachmentId: 'det-1', addability: 'on_duty' }
  beforeEach(() => {
    // A day shift that has already ended at noon today.
    state.session.detachments = [{ ...SITE, duty_ds_start: '00:00', duty_ds_end: '08:00' }]
    state.darOwned = new Map([['det-1', new Set(['2026-12-04', '2026-12-05'])]])
  })

  // Failure: today's submitted DAR read as "not submitted" (lines read only to yesterday), so a finished day shift is never judged.
  it('judges today once today\'s DAR is submitted, and holds an owned date with no submitted DAR', async () => {
    state.pool = [rosterGuard]
    state.session.dar_entries = [line('2026-12-05')]
    await render(current)
    expect(state.pivot!.detachmentBlocks[0].filled.finished['2026-12-05'].ds).toBe(true)
    expect(held()).toEqual({ '2026-12-04': 'unsubmitted' })
  })

  // Failure: a failed DAR read shown as a shortage, or as "not submitted".
  it('holds owned dates as unchecked when the DAR read fails, and every date when ownership is unknown', async () => {
    state.pool = [rosterGuard]
    state.errors = ['session:dar_entries']
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await render(current)
    expect(held()).toEqual({ '2026-12-04': 'unchecked', '2026-12-05': 'unchecked' })

    state.errors = []
    state.darError = 'Could not load sound-off comparisons for DAR sites.'
    state.darOwned = new Map()
    await render(current)
    expect(held()).toEqual(Object.fromEntries(['01', '02', '03', '04', '05'].map((d) => [`2026-12-${d}`, 'unchecked'])))
    vi.restoreAllMocks()
  })

  // Failure: a submitted DAR with a draft line left over (a post that left the roster) read "not submitted yet".
  it('judges a date whose submitted DAR still has a draft line', async () => {
    state.session.dar_entries = [line('2026-12-04'), { ...line('2026-12-04'), draft_or_submitted: 'draft' }, line('2026-12-05')]
    await render(current)
    expect(held()).toEqual({})
  })

  // Failure: a DAR submitted while the page loads giving no cells but "submitted", a false red short.
  it('holds a date whose DAR is submitted after the duty cells are read', async () => {
    state.onRead = async (db, table) => {
      if (db !== 'session') return
      // A slow DAR read: the cells must wait for it, not merely start after it.
      if (table === 'dar_entries') await new Promise((resolve) => setTimeout(resolve))
      if (table === 'dtr_entries') state.session.dar_entries = [line('2026-12-04')]
    }
    await render(current)
    expect(held()).toEqual({ '2026-12-04': 'unsubmitted', '2026-12-05': 'unsubmitted' })
  })

  // Failure: a site with no rostered guard skipping the DAR read, so every owned date reads "not submitted".
  it('judges a submitted date of a site with no rostered guards', async () => {
    state.session.dar_entries = [line('2026-12-04'), line('2026-12-05')]
    await render(current)
    expect(held()).toEqual({})
  })
})

describe('supervisor DMC page — rostered guards and "Off"', () => {
  const rostered = (id: string, fullName: string, addability = 'on_duty') => ({ id, fullName, detachmentId: 'det-1', addability })
  const guards = () => state.pivot!.detachmentBlocks[0].guards as Json[]
  const blanks = () => Object.fromEntries(guards().map((g) => [g.guardId, g.blankDays]))
  const current = { det: 'det-1', periodStart: '2026-12-01', periodEnd: '2026-12-15' }
  const line = (work_date: string, draft_or_submitted: string, guard_id: string | null = 'other') =>
    ({ detachment_id: 'det-1', work_date, guard_id, draft_or_submitted })

  it('lists rostered guards with no record in the period that contains today, and not in a past one', async () => {
    state.pool = [rostered('g-1', 'Guard One'), rostered('g-2', 'Guard Two', 'addable')]
    await render(current)
    expect(guards().map((g) => [g.guardName, g.totalHours, g.rosterOnly, g.manuallyAdded])).toEqual([['Guard One', 0, true, undefined]])
    expect(state.pivot!.stats.totalGuards).toBe(1)

    await render({ det: 'det-1', periodStart: '2026-11-16', periodEnd: '2026-11-30' })
    expect(guards()).toEqual([])
  })

  // Failure: the page finding a late End but not slotting it, so the cell shows a Start with no End (#651).
  it('carries the End of a duty closed after the read window in the Start\'s cell', async () => {
    const start = { id: 's-1', guard_id: 'g-1', type: 'start', submitted_at: '2026-11-30T19:00:00+08:00' }
    const end = { id: 'e-1', guard_id: 'g-1', type: 'end', submitted_at: '2026-12-03T08:00:00+08:00' }
    state.session.dtr_entries = [{ id: 'd-1', guard_id: 'g-1', detachment_id: 'det-1', work_date: '2026-11-30', status: 'present', employees: { full_name: 'Guard One' } }]
    state.session.guard_soundoffs = [start, end].map((r) => ({ ...r, detachment_id: 'det-1' }))
    state.admin.guard_soundoffs = [end]
    state.anchorRows = [start]
    await render({ det: 'det-1', periodStart: '2026-11-16', periodEnd: '2026-11-30' })
    expect(guards()[0].days['2026-11-30'].soundoffIds).toEqual({ start: 's-1', end: 'e-1', dayOff: null })
  })

  // Failure: no End link when the late End is all the guard has at the site shown: the Start is at another site, so no
  // sound-off is on screen and only the DTR entry names the guard (#682).
  it('finds the late End of a guard whose only record on screen is the DTR entry', async () => {
    const start = { id: 's-1', guard_id: 'g-1', type: 'start', submitted_at: '2026-11-30T19:00:00+08:00' }
    const end = { id: 'e-1', guard_id: 'g-1', type: 'end', submitted_at: '2026-12-03T08:00:00+08:00' }
    state.session.dtr_entries = [{ id: 'd-1', guard_id: 'g-1', detachment_id: 'det-1', work_date: '2026-11-30', status: 'present', time_in: null, time_out: end.submitted_at, employees: { full_name: 'Guard One' } }]
    state.session.guard_soundoffs = [{ ...start, detachment_id: 'det-other' }, { ...end, detachment_id: 'det-1' }]
    state.admin.guard_soundoffs = [end]
    state.anchorRows = [start]
    await render({ det: 'det-1', periodStart: '2026-11-16', periodEnd: '2026-11-30' })
    expect(guards()[0].days['2026-11-30'].soundoffIds).toEqual({ start: null, end: 'e-1', dayOff: null })
  })

  const seed = () => {
    state.pool = [rostered('g-1', 'Guard One'), rostered('g-3', 'Guard Three')]
    state.session.employees = [{ id: 'g-1', start_date: null }, { id: 'g-3', start_date: '2026-12-03' }]
    state.session.dar_entries = [
      line('2026-12-01', 'submitted'),
      line('2026-12-02', 'submitted'), line('2026-12-02', 'draft'),
      line('2026-12-03', 'amended', 'g-1'),
      line('2026-12-04', 'submitted'),
      line('2026-12-05', 'submitted'),
    ]
    // Only the service client sees g-1's record at a site outside the viewer's scope.
    state.admin.dtr_entries = [{ guard_id: 'g-1', work_date: '2026-12-04', detachment_id: 'det-9' }]
  }

  it('reads "Off" only for a past date with a fully submitted DAR that does not name the guard, on or after the start date', async () => {
    seed()
    await render(current)
    expect(blanks()).toEqual({
      'g-1': { '2026-12-01': 'off', '2026-12-04': 'elsewhere' },
      'g-3': { '2026-12-03': 'off', '2026-12-04': 'off' },
    })
  })

  it('never reads "Off" on a date with a sound-off suggestion', async () => {
    seed()
    state.suggestions = { 'g-3': { '2026-12-04': { label: '≈12.0', title: 'Sounded off' } } }
    await render(current)
    expect(blanks()['g-3']).toEqual({ '2026-12-03': 'off' })
  })

  // A sound-off at a DAR-owned site leaves no duty record until that DAR names the guard: the sound-off is the only trace.
  it('never reads "Off" on the work date of a sound-off at another site', async () => {
    seed()
    // A night shift elsewhere: the End next morning belongs to the Start's date, so the 4th can still read "Off".
    state.anchorRows = [
      { id: 's-1', guard_id: 'g-3', type: 'start', submitted_at: '2026-12-03T18:00:00+08:00' },
      { id: 's-2', guard_id: 'g-3', type: 'end', submitted_at: '2026-12-04T06:00:00+08:00' },
    ]
    await render(current)
    expect(blanks()['g-3']).toEqual({ '2026-12-04': 'off' })
  })

  // The page has already read this guard's sound-offs (one is on screen), so the extra read skips them: its rows must count too.
  it('never reads "Off" on the work date of a sound-off elsewhere for a guard who also has one at this site', async () => {
    seed()
    const here = { id: 's-1', guard_id: 'g-3', type: 'start', submitted_at: '2026-12-05T06:00:00+08:00' }
    state.session.guard_soundoffs = [{ ...here, detachment_id: 'det-1' }]
    state.anchorRows = [here, { id: 's-2', guard_id: 'g-3', type: 'start', submitted_at: '2026-12-03T06:00:00+08:00' }]
    await render(current)
    expect(blanks()['g-3']).toEqual({ '2026-12-04': 'off' })
  })

  it.each(['session:dar_entries', 'admin:dtr_entries', 'session:employees', 'admin:guard_soundoffs', 'sound-offs'])(
    'shows no "Off" anywhere when the %s read fails, and still renders', async (read) => {
      seed()
      vi.spyOn(console, 'error').mockImplementation(() => {})
      if (read === 'sound-offs') state.darError = 'Could not load sound-off comparisons for DAR sites.'
      else state.errors = [read]
      const html = await render(current)
      expect(html).toContain('data-testid="pivot"')
      expect(guards().flatMap((g) => Object.values(g.blankDays ?? {})).filter((v) => v === 'off')).toEqual([])
      vi.restoreAllMocks()
    })
})

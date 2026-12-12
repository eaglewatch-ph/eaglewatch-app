import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'

// Wiring: a server-action response render skips the guard reads, a plain load / router.refresh() reads them (h21).
const load = vi.fn()
vi.mock('@/lib/mcdo-stores/reconcile-data', () => ({ loadReconcileData: (...a: unknown[]) => load(...a) }))
const heldLoad = vi.fn()
const createAdmin = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: (...a: unknown[]) => createAdmin(...a) }))
const daysLoad = vi.fn()
vi.mock('@/lib/mcdo-stores/closed-store-link', async (orig) => ({ ...(await orig<object>()), loadUnsentIncidentDaysByDetachment: (...a: unknown[]) => daysLoad(...a) }))
const rovingLoad = vi.fn()
vi.mock('@/lib/mcdo-stores/mcdo-sends', () => ({ loadHeldCountsByDetachment: (...a: unknown[]) => heldLoad(...a), loadRovingPickCounts: (...a: unknown[]) => rovingLoad(...a) }))
let actionRender = false
vi.mock('@/lib/next/is-action-render', () => ({ isActionRender: async () => actionRender }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: async () => {} }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }) }))
let viewerRoles = ['admin']
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { roles: viewerRoles, status: 'active' } }) }) }) }),
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-11-13T04:00:00Z'), getRequestTodayPHT: () => '2026-11-13' }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/link', () => ({ default: () => null }))
vi.mock('@/components/nav/McDonaldsTabBar', () => ({ default: () => null }))
vi.mock('../ReconcileClient', () => ({ default: () => null }))

import ReconcilePage from '../page'

const payload = (coverageLoaded: boolean) => ({
  rows: [], linkedRows: [], unlinkedStores: [], closedUnlinkedStores: [], report: { classified: [], storesOursUnlinked: [], storesLinkedElsewhere: [] },
  counts: { activeTotal: 0, activeLinked: 0, activeResolved: 0, activeFranchise: 0 }, coverageLoaded,
})

const reconRow = (id: string, score: number) => ({
  detachment: { id, name: `Det ${id}`, status: 'operational', city: null, area: null, latitude: null, longitude: null, store_code: null },
  candidates: [{ store: { id: `s-${id}`, store_code: `C-${id}`, store_name: `Store ${id}`, region: null, pc: null, agency: null }, score, band: 'medium' }],
  saName: null,
  coverage: { posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null },
})
const withRows = (coverageLoaded: boolean) => ({ ...payload(coverageLoaded), rows: [reconRow('lo', 95), reconRow('few', 50), reconRow('many', 40), reconRow('none', 99)] })
const client = (el: any) => el.props.children[2]

afterEach(() => { vi.clearAllMocks(); actionRender = false; viewerRoles = ['admin'] })

beforeEach(() => { createAdmin.mockReturnValue({ admin: true }); heldLoad.mockResolvedValue({ counts: {} }); rovingLoad.mockResolvedValue({ ok: true, counts: {} }) })

describe('Reconcile page coverage wiring', () => {
  it('an action-response render passes coverage: false and hands the flag to the client', async () => {
    actionRender = true
    load.mockResolvedValue(payload(false))
    const el: any = await ReconcilePage()
    expect(load.mock.calls[0][1]).toMatchObject({ coverage: false })
    const client = el.props.children[2]
    expect(client.props.coverageLoaded).toBe(false)
  })

  it('a plain load / router.refresh() passes coverage: true', async () => {
    actionRender = false
    load.mockResolvedValue(payload(true))
    const el: any = await ReconcilePage()
    expect(load.mock.calls[0][1]).toMatchObject({ coverage: true })
    expect(el.props.children[2].props.coverageLoaded).toBe(true)
  })
})

describe('Reconcile page held-UIR counts', () => {
  it('merges the counts into rows as heldCount and sorts held desc, then score desc', async () => {
    load.mockResolvedValue(withRows(true))
    heldLoad.mockResolvedValue({ counts: { many: 5, few: 1 } })
    const props = client(await ReconcilePage()).props
    expect(heldLoad).toHaveBeenCalledWith({ admin: true })
    expect(props.heldFailed).toBe(false)
    expect(props.initialRows.map((r: any) => [r.detachment.id, r.heldCount])).toEqual([['many', 5], ['few', 1], ['none', 0], ['lo', 0]])
  })

  it('a returned { error: true } passes heldFailed through and leaves the rows as loaded (no heldCount)', async () => {
    load.mockResolvedValue(withRows(true))
    heldLoad.mockResolvedValue({ error: true })
    const props = client(await ReconcilePage()).props
    expect(props.heldFailed).toBe(true)
    expect(props.initialRows.map((r: any) => r.detachment.id)).toEqual(['lo', 'few', 'many', 'none'])
    expect(props.initialRows.every((r: any) => r.heldCount === undefined)).toBe(true)
  })

  it('a thrown setup (client creation or read) gives heldFailed true without crashing the page', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    load.mockResolvedValue(withRows(true))
    createAdmin.mockImplementation(() => { throw new Error('no service key') })
    expect(client(await ReconcilePage()).props.heldFailed).toBe(true)
    createAdmin.mockReturnValue({ admin: true })
    heldLoad.mockRejectedValue(new Error('boom'))
    expect(client(await ReconcilePage()).props.heldFailed).toBe(true)
    log.mockRestore()
  })

  it('still reads the counts on an action-response render (only the guard reads are skipped)', async () => {
    actionRender = true
    load.mockResolvedValue(withRows(false))
    heldLoad.mockResolvedValue({ counts: { few: 2 } })
    const props = client(await ReconcilePage()).props
    expect(load.mock.calls[0][1]).toMatchObject({ coverage: false })
    expect(heldLoad).toHaveBeenCalledTimes(1)
    expect(props.initialRows[0]).toMatchObject({ heldCount: 2 })
    expect(props.initialRows[0].detachment.id).toBe('few')
  })
})

describe('Reconcile page roving counts', () => {
  const roving = (id: string) => ({ detachment: { id, name: `Det ${id}` }, classification: 'roving', note: null, coverage: {} })
  const franchise = { detachment: { id: 'f1', name: 'Det f1' }, classification: 'franchise', note: null, coverage: {} }
  const classified = () => ({ ...payload(true), report: { classified: [roving('r1'), roving('r2'), franchise], storesOursUnlinked: [], storesLinkedElsewhere: [] }, openStores: [] })

  it('puts the not-picked count on each roving card (0 when none) and on no other class, and passes openStores', async () => {
    load.mockResolvedValue(classified())
    rovingLoad.mockResolvedValue({ ok: true, counts: { r1: 4 } })
    const props = client(await ReconcilePage()).props
    expect(rovingLoad).toHaveBeenCalledWith({ admin: true })
    expect(props.report.classified.map((r: any) => [r.detachment.id, r.rovingPickHeld])).toEqual([['r1', 4], ['r2', 0], ['f1', undefined]])
    expect(props.openStores).toEqual([])
  })

  it('an SA-only viewer gets no roving count and no service-role read (failure caught: a post-wide total of reports outside their assigned stores); a supervisor still does', async () => {
    load.mockResolvedValue(classified())
    rovingLoad.mockResolvedValue({ ok: true, counts: { r1: 4 } })
    viewerRoles = ['sa']
    expect(client(await ReconcilePage()).props.report.classified.every((r: any) => r.rovingPickHeld === undefined)).toBe(true)
    expect(rovingLoad).not.toHaveBeenCalled()
    viewerRoles = ['supervisor']
    expect(client(await ReconcilePage()).props.report.classified.map((r: any) => r.rovingPickHeld)).toEqual([4, 0, undefined])
  })

  it('a failed count read leaves the cards without a count (hidden), never a 0, and the page still renders', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    load.mockResolvedValue(classified())
    rovingLoad.mockResolvedValue({ error: true })
    expect(client(await ReconcilePage()).props.report.classified.every((r: any) => r.rovingPickHeld === undefined)).toBe(true)
    rovingLoad.mockRejectedValue(new Error('boom'))
    expect(client(await ReconcilePage()).props.report.classified.every((r: any) => r.rovingPickHeld === undefined)).toBe(true)
    log.mockRestore()
  })
})

describe('Reconcile page closed-store offers', () => {
  const closedStore = { id: 'cs', store_code: 'C-949', store_name: 'Closed Store', region: null, pc: null, agency: null, closed_at: '2026-11-12T16:00:00Z' }
  const setup = (days: string[]) => {
    load.mockResolvedValue({ ...withRows(true), closedUnlinkedStores: [closedStore] })
    heldLoad.mockResolvedValue({ counts: { many: 5 } })
    daysLoad.mockResolvedValue(new Map([['many', days]]))
  }
  const latestDays = (props: any) => props.initialRows.filter((r: any) => r.latestUnsentDay).map((r: any) => [r.detachment.id, r.latestUnsentDay])

  it('ships the closed stores once and the latest unsent incident day on a held post', async () => {
    setup(['2026-10-20', '2026-11-13', '2026-11-02'])
    const props = client(await ReconcilePage()).props
    expect(props.closedStores).toEqual([closedStore])
    expect(latestDays(props)).toEqual([['many', '2026-11-13']])
    expect(props.initialRows.some((r: any) => 'closedOffers' in r)).toBe(false)
    expect(daysLoad).toHaveBeenCalledTimes(1)
  })

  it('offers nothing when the post has no held incidents, a day is unreadable, or the read fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    setup([])
    let props = client(await ReconcilePage()).props
    expect(latestDays(props)).toEqual([])
    expect(props.closedStores).toEqual([])
    daysLoad.mockResolvedValue(new Map([['many', ['2026-10-20', '']]]))
    props = client(await ReconcilePage()).props
    expect(latestDays(props)).toEqual([])
    daysLoad.mockRejectedValue(new Error('boom'))
    props = client(await ReconcilePage()).props
    expect(latestDays(props)).toEqual([])
    expect(props.closedStores).toEqual([])
    log.mockRestore()
  })

  // Catches: a per-post loop (N held posts = N x 2-3 sequential reads on every click, action renders included) creeping back.
  it('reads the incident days of ALL held posts in ONE grouped load, on an action render too', async () => {
    actionRender = true
    const rows = Array.from({ length: 25 }, (_, i) => reconRow(`h${i}`, 50))
    load.mockResolvedValue({ ...payload(false), rows, closedUnlinkedStores: [closedStore] })
    heldLoad.mockResolvedValue({ counts: Object.fromEntries(rows.map((r) => [r.detachment.id, 1])) })
    daysLoad.mockResolvedValue(new Map(rows.map((r) => [r.detachment.id, ['2026-11-01']])))
    const props = client(await ReconcilePage()).props
    expect(daysLoad).toHaveBeenCalledTimes(1)
    expect([...daysLoad.mock.calls[0][1]].sort()).toEqual(rows.map((r) => r.detachment.id).sort())
    expect(latestDays(props)).toHaveLength(25)
  })

  // Catches: a failed grouped read crashing the page, or offering a closed store for a post whose days could not be read.
  it('a thrown grouped load offers no closed store but the page still renders its rows', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rows = Array.from({ length: 3 }, (_, i) => reconRow(`h${i}`, 50))
    load.mockResolvedValue({ ...payload(true), rows, closedUnlinkedStores: [closedStore] })
    heldLoad.mockResolvedValue({ counts: Object.fromEntries(rows.map((r) => [r.detachment.id, 1])) })
    daysLoad.mockRejectedValue(new Error('boom'))
    const props = client(await ReconcilePage()).props
    expect(props.initialRows).toHaveLength(3)
    expect(latestDays(props)).toEqual([])
    expect(props.closedStores).toEqual([])
    expect(daysLoad).toHaveBeenCalledTimes(1)
    log.mockRestore()
  })
})

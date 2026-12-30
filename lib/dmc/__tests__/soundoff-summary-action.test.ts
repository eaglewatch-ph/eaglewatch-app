import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// loadDtrCellSoundoffs is a 'use server' action: auth and scope helpers are mocked and the REAL summary
// loader runs over a fake client, so the gates, the per-sound-off scope check and the minutesPastEnd source
// can be exercised without a database.
type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  detachments: {} as Record<string, unknown>,
  detachmentsError: null as unknown,
  soundoffs: [] as Row[],
  soundoffsError: null as unknown,
  extensions: [] as Row[],
  closures: [] as Row[],
  requireSectionView: vi.fn(),
  requireSupervisorOrAdmin: vi.fn(),
  getSaActionableDetachmentIds: vi.fn(),
  fromTables: [] as string[],
  darRows: [] as Row[],
  darFilters: [] as unknown[][],
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      h.fromTables.push(table)
      let ids: string[] = []
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'is', 'not', 'gte', 'lte', 'order', 'range', 'limit']) q[m] = () => q
      for (const m of ['eq', 'in']) q[m] = (col: string, v: unknown) => {
        if (table === 'dar_entries') h.darFilters.push([m, col, v])
        if (m === 'in') ids = v as string[]
        return q
      }
      q.then = (res: (v: { data: unknown[] | null; error: unknown }) => unknown) => {
        if (table === 'detachments') {
          return res({ data: h.detachmentsError ? null : ids.map((i) => h.detachments[i]).filter(Boolean), error: h.detachmentsError })
        }
        if (table === 'guard_soundoffs') {
          // the main read filters by id; the reused-photo read (by guard_id) matches nothing
          const data = h.soundoffsError ? null : h.soundoffs.filter((r) => ids.includes(r.id as string))
          return res({ data, error: h.soundoffsError })
        }
        if (table === 'detachment_closures') return res({ data: h.closures, error: null })
        if (table === 'dar_entries') return res({ data: h.darRows, error: null })
        if (table === 'duty_extensions') return res({ data: h.extensions, error: null })
        return res({ data: [], error: null })
      }
      return q
    },
  }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: h.requireSectionView }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: h.requireSupervisorOrAdmin }))
vi.mock('@/lib/dtr-scope', () => ({ getSaActionableDetachmentIds: h.getSaActionableDetachmentIds }))
const loadWindows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows: loadWindows }))

import { loadDtrCellDarPost, loadDtrCellSoundoffs, type DtrCellSoundoffsInput } from '@/lib/dmc/soundoff-summary-action'

const DET = '11111111-1111-4111-8111-111111111111'
const OTHER_DET = '22222222-2222-4222-8222-222222222222'
const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const S2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const S3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const input = (over: Partial<DtrCellSoundoffsInput> = {}): DtrCellSoundoffsInput => ({
  surface: 'reports-sa', detachmentId: DET, workDate: '2026-10-01', soundoffIds: [S1], ...over,
})
const soundoff = (id: string, detachment_id: string, over: Row = {}): Row => ({
  id, guard_id: 'g1', detachment_id, type: 'start', shift: 'DS', hours_rendered: 12,
  photo_url: null, photo_source: null, photo_lost_at: null, latitude: null, longitude: null,
  submitted_at: '2026-10-01T00:00:00.000Z', updated_at: null, submitted_by: 'u-guard', last_edited_by: null,
  edit_reason_code: null, edit_reason_detail: null, ...over,
})
const access = (over: Record<string, unknown> = {}) => ({
  ok: true as const,
  access: { userId: 'u1', roles: ['sa'], isAdmin: false, ...over },
})
const detRow = (id: string, over: Row = {}): Row => ({
  id, status: 'operational', duty_ds_end: '18:00', duty_ns_end: '06:00', clients: { name: 'McDonalds' }, ...over,
})

let errorSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  h.fromTables.length = 0
  h.darFilters.length = 0
  h.darRows = [{ post_name_at_submit: null, detachment_posts: { post_name: 'Main Gate' } }]
  h.detachments = { [DET]: detRow(DET), [OTHER_DET]: detRow(OTHER_DET, { duty_ds_end: '16:00' }) }
  h.detachmentsError = null
  h.soundoffs = [soundoff(S1, DET)]
  h.soundoffsError = null
  h.extensions = []
  h.closures = []
  h.requireSectionView.mockResolvedValue(access())
  h.getSaActionableDetachmentIds.mockResolvedValue([DET])
  loadWindows.mockResolvedValue({ ok: true, windows: [] })
  h.requireSupervisorOrAdmin.mockResolvedValue({ userId: 'u1', isAdmin: false, detachmentIds: [DET] })
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => errorSpy.mockRestore())

const AUX = ['guard_soundoff_audit', 'duty_extensions', 'undertime_reports', 'employees']
/** Denied, and none of the sound-off detail tables were read. */
const denied = (r: unknown) => {
  expect(r).toEqual({ error: expect.stringContaining("don't have access") })
  expect(r).not.toHaveProperty('data')
  for (const t of AUX) expect(h.fromTables).not.toContain(t)
}

describe('loadDtrCellSoundoffs — input validation', () => {
  it.each([
    ['unknown surface', { surface: 'admin' }],
    ['non-uuid detachment', { detachmentId: 'nope' }],
    ['impossible date', { workDate: '2026-02-30' }],
    ['malformed date', { workDate: '10/01/2026' }],
    ['no ids', { soundoffIds: [] }],
    ['four ids', { soundoffIds: [S1, S2, DET, OTHER_DET] }],
    ['non-uuid id', { soundoffIds: ['x'] }],
  ])('rejects %s before any gate or read', async (_n, over) => {
    const r = await loadDtrCellSoundoffs(input(over as Partial<DtrCellSoundoffsInput>))
    expect(r).toEqual({ error: expect.stringContaining('not valid') })
    expect(h.requireSectionView).not.toHaveBeenCalled()
    expect(h.fromTables).toEqual([])
  })
})

describe("loadDtrCellSoundoffs — surface 'reports-sa'", () => {
  it('signed out -> denied', async () => {
    h.requireSectionView.mockResolvedValue({ ok: false, error: 'Not signed in' })
    denied(await loadDtrCellSoundoffs(input()))
  })

  it('an admin whose classification cannot view reports-sa -> denied', async () => {
    h.requireSectionView.mockResolvedValue({ ok: false, error: 'Your classification does not have access to this section' })
    denied(await loadDtrCellSoundoffs(input()))
    expect(h.requireSectionView).toHaveBeenCalledWith('reports-sa')
  })

  it('a role the DTR pages do not serve (e.g. a guard) -> denied', async () => {
    h.requireSectionView.mockResolvedValue(access({ roles: ['guard'] }))
    denied(await loadDtrCellSoundoffs(input()))
  })

  // #2102: a store the viewer COVERS on the cell's date is readable; the write set (getSaActionableDetachmentIds) is not widened.
  it('a covered store on the cell date is readable; outside the window, or a failed coverage read, is denied', async () => {
    h.getSaActionableDetachmentIds.mockResolvedValue([OTHER_DET])
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: DET, from: '2026-10-01', until: '2026-10-31' }] })
    expect(await loadDtrCellSoundoffs(input())).toHaveProperty('ok', true)
    h.fromTables.length = 0
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: DET, from: '2026-09-01', until: '2026-09-30' }] })
    denied(await loadDtrCellSoundoffs(input()))
    loadWindows.mockResolvedValue({ ok: false })
    denied(await loadDtrCellSoundoffs(input()))
  })

  it('a scoped SA asking for a cell detachment outside their scope -> denied, no read', async () => {
    h.getSaActionableDetachmentIds.mockResolvedValue([OTHER_DET])
    denied(await loadDtrCellSoundoffs(input()))
    expect(h.fromTables).toEqual([])
  })

  it('a scoped SA with no stores at all -> denied', async () => {
    h.getSaActionableDetachmentIds.mockResolvedValue([])
    denied(await loadDtrCellSoundoffs(input()))
  })

  it('a scoped SA on their own detachment gets the summaries', async () => {
    const r = await loadDtrCellSoundoffs(input())
    expect(r).toMatchObject({ ok: true, data: { summaries: { [S1]: { id: S1, type: 'start' } } } })
    expect(h.getSaActionableDetachmentIds).toHaveBeenCalledWith(expect.anything(), 'u1', false)
  })

  it('the admin tier sees any detachment without the SA scope lookup', async () => {
    h.requireSectionView.mockResolvedValue(access({ roles: ['admin'], isAdmin: true }))
    expect(await loadDtrCellSoundoffs(input())).toMatchObject({ ok: true })
    expect(h.getSaActionableDetachmentIds).not.toHaveBeenCalled()
  })

  it('a supervisor with no SA role is limited to their own stores (no whole-client browse)', async () => {
    h.requireSectionView.mockResolvedValue(access({ roles: ['supervisor'] }))
    h.getSaActionableDetachmentIds.mockResolvedValue([OTHER_DET])
    denied(await loadDtrCellSoundoffs(input()))
    expect(h.fromTables).toEqual([])
    h.getSaActionableDetachmentIds.mockResolvedValue([DET])
    expect(await loadDtrCellSoundoffs(input())).toMatchObject({ ok: true })
  })

  it('a client the reports-sa DTR pages do not draw, or an inactive store -> denied', async () => {
    h.detachments[DET] = detRow(DET, { clients: { name: 'Some Other Client' } })
    denied(await loadDtrCellSoundoffs(input()))
    h.detachments[DET] = detRow(DET, { status: 'terminated' })
    denied(await loadDtrCellSoundoffs(input()))
  })

  describe('an auto-closed store is served up to its last day', () => {
    // The date is the cell's: a closed store's history stays readable for dates on or before end_date.
    it('cell on end_date -> returned; end_date + 1 -> denied; undated terminated -> denied', async () => {
      h.detachments[DET] = detRow(DET, { status: 'terminated', end_date: '2026-10-01' })
      expect(await loadDtrCellSoundoffs(input({ workDate: '2026-10-01' }))).toMatchObject({ ok: true })
      h.fromTables.length = 0
      denied(await loadDtrCellSoundoffs(input({ workDate: '2026-10-02' })))
      h.detachments[DET] = detRow(DET, { status: 'terminated', end_date: null })
      denied(await loadDtrCellSoundoffs(input({ workDate: '2026-10-01' })))
    })

    it('a date inside a closed period of a reopened store -> denied', async () => {
      h.detachments[DET] = detRow(DET, { status: 'terminated', end_date: '2026-10-20' })
      h.closures = [{ detachment_id: DET, closed_from: '2026-10-05', closed_to: '2026-10-08' }]
      expect(await loadDtrCellSoundoffs(input({ workDate: '2026-10-04' }))).toMatchObject({ ok: true })
      h.fromTables.length = 0
      denied(await loadDtrCellSoundoffs(input({ workDate: '2026-10-06' })))
    })

    it("another store's sound-off in the cell is checked against the same date", async () => {
      h.getSaActionableDetachmentIds.mockResolvedValue([DET, OTHER_DET])
      h.detachments[OTHER_DET] = detRow(OTHER_DET, { status: 'terminated', end_date: '2026-09-30' })
      h.soundoffs = [soundoff(S2, OTHER_DET)]
      denied(await loadDtrCellSoundoffs(input({ soundoffIds: [S2], workDate: '2026-10-01' })))
      h.detachments[OTHER_DET] = detRow(OTHER_DET, { status: 'terminated', end_date: '2026-10-01' })
      expect(await loadDtrCellSoundoffs(input({ soundoffIds: [S2], workDate: '2026-10-01' }))).toMatchObject({ ok: true })
    })
  })

  it('a cell detachment the caller cannot read (RLS) -> denied', async () => {
    delete h.detachments[DET]
    denied(await loadDtrCellSoundoffs(input()))
  })
})

describe("loadDtrCellSoundoffs — surface 'supervisor-dmc'", () => {
  const sup = (over: Partial<DtrCellSoundoffsInput> = {}) => input({ surface: 'supervisor-dmc', ...over })

  it('wrong role (the gate throws) -> denied, and the reports-sa gate is not consulted', async () => {
    h.requireSupervisorOrAdmin.mockRejectedValue(new Error('Forbidden: supervisor or admin role required'))
    denied(await loadDtrCellSoundoffs(sup()))
    expect(h.requireSectionView).not.toHaveBeenCalled()
  })

  it('a signed-out redirect is rethrown, not turned into a result', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    h.requireSupervisorOrAdmin.mockRejectedValue(redirect)
    await expect(loadDtrCellSoundoffs(sup())).rejects.toBe(redirect)
  })

  it("a cell detachment outside the supervisor's assigned set -> denied", async () => {
    h.requireSupervisorOrAdmin.mockResolvedValue({ userId: 'u1', isAdmin: false, detachmentIds: [OTHER_DET] })
    denied(await loadDtrCellSoundoffs(sup()))
  })

  it('an assigned detachment returns the summaries (any client or status, as the portal page does)', async () => {
    h.detachments[DET] = detRow(DET, { clients: { name: 'Some Other Client' }, status: 'terminated' })
    expect(await loadDtrCellSoundoffs(sup())).toMatchObject({ ok: true, data: { summaries: { [S1]: { id: S1 } } } })
    expect(h.requireSectionView).not.toHaveBeenCalled()
  })

  it("a sound-off of another detachment outside the supervisor's set -> denied, no data", async () => {
    h.soundoffs = [soundoff(S2, OTHER_DET)]
    denied(await loadDtrCellSoundoffs(sup({ soundoffIds: [S2] })))
  })

  it("a sound-off of another assigned detachment is returned", async () => {
    h.requireSupervisorOrAdmin.mockResolvedValue({ userId: 'u1', isAdmin: false, detachmentIds: [DET, OTHER_DET] })
    h.soundoffs = [soundoff(S2, OTHER_DET)]
    expect(await loadDtrCellSoundoffs(sup({ soundoffIds: [S2] }))).toMatchObject({ ok: true, data: { summaries: { [S2]: { id: S2 } } } })
  })
})

describe('loadDtrCellSoundoffs — sound-offs are scope-checked individually', () => {
  it("another IN-SCOPE detachment's sound-off in this cell is returned, minutesPastEnd from the CELL's duty end", async () => {
    // The guard worked a shift at OTHER_DET (duty end 16:00) the same day; the cell belongs to DET (duty end 18:00).
    h.getSaActionableDetachmentIds.mockResolvedValue([DET, OTHER_DET])
    // 12:30Z = 20:30 PHT: 150 min past 18:00 (the cell's end), 270 min past 16:00 (the sound-off's own store)
    h.soundoffs = [soundoff(S2, OTHER_DET, { type: 'end', submitted_at: '2026-10-01T12:30:00.000Z' })]
    h.extensions = [{ soundoff_id: S2, prescribed_hours: 12, actual_hours: 14, extension_hours: 2 }]
    const r = await loadDtrCellSoundoffs(input({ soundoffIds: [S2] }))
    expect(r).toMatchObject({
      ok: true,
      data: { summaries: { [S2]: { id: S2, extensionDetail: { scheduledEndIso: '2026-10-01T18:00:00+08:00', minutesPastEnd: 150 } } } },
    })
  })

  it("an OUT-OF-SCOPE detachment's sound-off in this cell -> error, no data, no detail reads", async () => {
    h.getSaActionableDetachmentIds.mockResolvedValue([DET])
    h.soundoffs = [soundoff(S2, OTHER_DET)]
    denied(await loadDtrCellSoundoffs(input({ soundoffIds: [S2] })))
  })

  it('a mixed batch with one out-of-scope id -> error and NO data (not even the in-scope one)', async () => {
    h.getSaActionableDetachmentIds.mockResolvedValue([DET])
    h.soundoffs = [soundoff(S1, DET), soundoff(S2, OTHER_DET)]
    denied(await loadDtrCellSoundoffs(input({ soundoffIds: [S1, S2] })))
  })

  it("an out-of-scope-CLIENT or inactive store's sound-off is denied like the grid would never draw it", async () => {
    h.getSaActionableDetachmentIds.mockResolvedValue([DET, OTHER_DET])
    h.detachments[OTHER_DET] = detRow(OTHER_DET, { clients: { name: 'Some Other Client' } })
    h.soundoffs = [soundoff(S2, OTHER_DET)]
    denied(await loadDtrCellSoundoffs(input({ soundoffIds: [S2] })))
  })

  it('an id that does not exist / is deleted -> not found error, no data', async () => {
    const r = await loadDtrCellSoundoffs(input({ soundoffIds: [S1, S3] }))
    expect(r).toEqual({ error: expect.stringContaining('not found') })
    expect(r).not.toHaveProperty('data')
  })
})

describe('loadDtrCellSoundoffs — what comes back', () => {
  it('duplicate ids are collapsed', async () => {
    const r = await loadDtrCellSoundoffs(input({ soundoffIds: [S1, S1.toUpperCase()] }))
    expect(r).toMatchObject({ ok: true })
  })

  it('returns every requested cell sound-off (start + end)', async () => {
    h.soundoffs = [soundoff(S1, DET), soundoff(S2, DET, { type: 'end' })]
    const r = await loadDtrCellSoundoffs(input({ soundoffIds: [S1, S2] }))
    expect(r).toMatchObject({ ok: true })
    expect(Object.keys((r as { data: { summaries: object } }).data.summaries).sort()).toEqual([S1, S2])
  })

  it('a database error -> fixed text, no exception text, logged with a constant message and ids only', async () => {
    h.soundoffsError = { code: '42501', message: 'permission denied for Juan dela Cruz' }
    const r = await loadDtrCellSoundoffs(input())
    expect(r).toEqual({ error: "Couldn't load the sound-off details. Try again." })
    expect(JSON.stringify(r)).not.toContain('Juan')
    expect(errorSpy).toHaveBeenCalledWith('[dtr-cell-soundoffs] load failed', expect.objectContaining({ surface: 'reports-sa', detachmentId: DET }))
  })

  it('a failed detachment read -> the same fixed text, no sound-off read', async () => {
    h.detachmentsError = { code: '42501', message: 'denied' }
    const r = await loadDtrCellSoundoffs(input())
    expect(r).toEqual({ error: "Couldn't load the sound-off details. Try again." })
    expect(h.fromTables).not.toContain('guard_soundoffs')
  })
})

describe('loadDtrCellDarPost — the DAR card post, behind the same gate', () => {
  const ask = (detachmentId: string) =>
    loadDtrCellDarPost({ surface: 'reports-sa', detachmentId, workDate: '2026-10-01', guardId: S1 })

  it('returns the post for a site the SA covers', async () => {
    expect(await ask(DET)).toEqual({ ok: true, data: { post: 'Main Gate', filed: true } })
  })

  // Failure caught: a post renamed after filing showing its new name on a past day's card.
  it('shows the post name as filed, and the current name only for a row with no snapshot', async () => {
    h.darRows = [
      { post_name_at_submit: 'Main Gate', detachment_posts: { post_name: 'West Gate' } },
      { post_name_at_submit: null, detachment_posts: { post_name: 'North Post' } },
    ]
    expect(await ask(DET)).toEqual({ ok: true, data: { post: 'Main Gate, North Post', filed: true } })
  })

  // Failure caught: a line row security hides (no rows, no error) read as a filed line with no post.
  it('tells no readable line apart from a filed line with no post name', async () => {
    h.darRows = []
    expect(await ask(DET)).toEqual({ ok: true, data: { post: null, filed: false } })
    h.darRows = [{ post_name_at_submit: null, detachment_posts: null }]
    expect(await ask(DET)).toEqual({ ok: true, data: { post: null, filed: true } })
  })

  // Failure caught: the card listing another guard's, day's or site's post, or an unfiled draft, beside the filed hours.
  it('reads only this guard, day and site, and only filed rows', async () => {
    await ask(DET)
    expect(h.darFilters).toEqual(expect.arrayContaining([
      ['eq', 'detachment_id', DET],
      ['eq', 'guard_id', S1],
      ['eq', 'work_date', '2026-10-01'],
      ['in', 'draft_or_submitted', ['submitted', 'amended']],
    ]))
  })

  // Failure caught: the new action naming another site's post to a caller who cannot open that cell.
  it('denies a site outside the SA scope without reading the DAR', async () => {
    expect(await ask(OTHER_DET)).toEqual({ error: expect.stringContaining("don't have access") })
    expect(h.fromTables).not.toContain('dar_entries')
  })
})

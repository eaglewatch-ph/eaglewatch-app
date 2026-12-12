// loadOverdueRows drops the admin TIER (admin | super_admin | department_manager)
// from the overdue list — they are exempt from the accessibility gate. A profile
// that carries only 'department_manager' / 'super_admin' (no injected 'admin' role)
// must be dropped too; a guard / supervisor must still be listed.
import { describe, it, expect, vi, beforeEach } from 'vitest'

import type { ChaseEmployee } from '../chase'
import type { GroupLink } from '../group'

type Prof = { id: string; email: string; full_name: string | null; roles: string[]; last_accessibility_at: string | null }
let profiles: Prof[] = []
let readError: { message: string } | null = null
let adminOn = false
let roster: ChaseEmployee[] = []
let linksMap = new Map<string, GroupLink>()
const getUserById = vi.fn()
/** The exact count every accessibility_reports head read returns (the trend counts once per cycle window). */
let reportCount = 0
/** Set to make the reads come back as the status-0 transport failure: no data, no error, no count. */
let reportsTransportDown = false
/** Set to make every accessibility_reports read come back as `{ error }` with no count and no rows. */
let reportsError: { message: string } | null = null
/** accessibility_reports reads: `reportCount` for every count, whatever the filters. */
/** The [gt, lte] bounds of every windowed reports read, in call order. */
let windows: Array<{ gt?: string; lte?: string }> = []
const reportsChain = () => {
  const q: Record<string, unknown> = {}
  const w: { gt?: string; lte?: string } = {}
  for (const k of ['select', 'gte', 'eq']) q[k] = () => q
  for (const k of ['gt', 'lte'] as const) q[k] = (_col: string, v: string) => { w[k] = v; if (!windows.includes(w)) windows.push(w); return q }
  q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(reportsTransportDown ? { count: null, data: null, error: null, status: 0 } : reportsError ? { count: null, data: null, error: reportsError } : { count: reportCount, data: null, error: null, status: 200 }).then(res, rej)
  return q
}

vi.mock('server-only', () => ({}))
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    // fetchAllRows pages with .order().range(): serve a 1,000-row cap like PostgREST does.
    from: (table: string) => table === 'accessibility_reports' ? reportsChain() : ({
      select: () => ({
        eq: () => ({
          order: () => ({
            range: async (from: number, to: number) => ({
              data: readError ? null : profiles.slice(from, to + 1), error: readError, status: 200,
            }),
          }),
        }),
      }),
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ auth: { admin: { getUserById } } }),
  hasAdminClient: () => adminOn,
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: async () => [], selectInChunksStrict: async () => [], selectAllInChunks: async () => [] }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn() }))
vi.mock('../chase-roster', () => ({ loadChaseRoster: async () => roster }))
vi.mock('../resolve', () => ({
  fetchMultiAccountLinks: async () => linksMap,
  fetchEmployeesByUserIds: async () => new Map(),
}))

import { loadOverdueRows, getActiveNonAdminProfiles, loadAccessibilityMetrics, loadComplianceTrend, attachLastSignIns, loadGuardSignIns } from '../loader'
import { neverSubmittedHint, ACCESSIBILITY_CYCLE_DAYS } from '../overdue'
import { classifyGuards, filterOverdueRowsToGuards, splitOverdueForChase } from '../chase'

const p = (id: string, roles: string[]): Prof => ({
  id, email: `${id}@x.test`, full_name: id, roles, last_accessibility_at: null,
})

beforeEach(() => {
  readError = null
  reportCount = 0
  windows = []
  reportsTransportDown = false
  reportsError = null
  adminOn = false
  roster = []
  linksMap = new Map()
  getUserById.mockReset()
  profiles = [
    p('u-dm', ['department_manager']),
    p('u-super', ['super_admin']),
    p('u-admin', ['admin']),
    p('u-guard', ['guard']),
    p('u-sup', ['supervisor']),
  ]
})

// Failure caught (R1-B10): with no service-role client both reminder reads were skipped and every guard showed a dash, as if never reminded.
describe('loadOverdueRows reminder check', () => {
  it('a missing service role marks the reminder fields unknown; with the client present they are known', async () => {
    adminOn = false
    expect((await loadOverdueRows()).every((r) => r.reminderCheckFailed === true)).toBe(true)
    adminOn = true
    expect((await loadOverdueRows()).every((r) => !r.reminderCheckFailed)).toBe(true)
  })
})

describe('loadOverdueRows admin-tier exclusion', () => {
  it('lists only the non-tier accounts — DM-only and Super-only profiles are exempt like admin', async () => {
    const rows = await loadOverdueRows()
    expect(rows.map((r) => r.id).sort()).toEqual(['u-guard', 'u-sup'])
  })
})

// Failure caught: an unpaged / error-swallowing profiles read made linked guards beyond row 1,000 (or every guard, on a failed read) look like inactive logins -> "No account".
describe('getActiveNonAdminProfiles completeness', () => {
  it('reads past the 1,000-row page and throws on a failed read', async () => {
    profiles = Array.from({ length: 1001 }, (_, i) => p(`u${String(i).padStart(4, '0')}`, ['guard']))
    expect((await getActiveNonAdminProfiles()).activeAccounts.has('u1000')).toBe(true)
    readError = { message: 'boom' }
    await expect(getActiveNonAdminProfiles()).rejects.toThrow()
  })
})

// Failure caught: one failed auth read (or a missing service role) threw the whole Overdue page instead of leaving that guard's sign-in blank (#2457);
// and (R1-B4, #2601) a failed read was worded as a fact, "Never signed in", where the truth is "unknown".
describe('attachLastSignIns', () => {
  it('shows Sign-in unknown when one login predates the form and the other read fails', async () => {
    adminOn = true
    const [row] = await loadOverdueRows()
    const accountIds = [row.id, 'second-login']
    getUserById.mockImplementation(async (id: string) => {
      if (id === 'second-login') throw new Error('auth down')
      return { data: { user: { last_sign_in_at: '2020-01-01T00:00:00Z' } }, error: null }
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const [listed] = await attachLastSignIns([{ ...row, accountIds }])
      const packed = await loadGuardSignIns([{ employeeId: 'guard-1', accountIds }])
      expect(neverSubmittedHint(listed)).toBe('Sign-in unknown')
      expect(neverSubmittedHint(packed.get('guard-1')!)).toBe('Sign-in unknown')
    } finally {
      warn.mockRestore()
    }
  })

  it('a failed sign-in read leaves that row unknown and the page loads; the other guard keeps its stamp', async () => {
    adminOn = true
    getUserById
      .mockRejectedValueOnce(new Error('auth down'))
      .mockResolvedValueOnce({ data: { user: { last_sign_in_at: '2026-11-01T00:00:00Z' } }, error: null })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rows = await attachLastSignIns(await loadOverdueRows())
    expect(rows).toHaveLength(2)
    expect(rows.filter((r) => r.lastSignInAt === null && r.lastSignInUnknown)).toHaveLength(1)
    expect(rows.filter((r) => r.lastSignInAt === '2026-11-01T00:00:00Z' && !r.lastSignInUnknown)).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith('[accessibility/loader] last sign-in read failed', expect.anything())
    warn.mockRestore()
  })

  it('a missing service role is unknown for every row; a read that succeeded with no sign-in is a true "never"', async () => {
    adminOn = false
    const none = await attachLastSignIns(await loadOverdueRows())
    expect(none.every((r) => r.lastSignInAt === null && r.lastSignInUnknown)).toBe(true)
    adminOn = true
    getUserById.mockResolvedValue({ data: { user: { last_sign_in_at: null } }, error: null })
    const never = await attachLastSignIns(await loadOverdueRows())
    expect(never.every((r) => r.lastSignInAt === null && !r.lastSignInUnknown)).toBe(true)
  })

  // R1-S1 (#2601): every sort, page and detachment change re-read every never-submitted login in the organization through the auth admin API.
  it('loadOverdueRows reads no sign-ins; attachLastSignIns reads only the Never submitted rows it is given', async () => {
    adminOn = true
    getUserById.mockResolvedValue({ data: { user: { last_sign_in_at: '2026-11-01T00:00:00Z' } }, error: null })
    const all = await loadOverdueRows()
    expect(getUserById).not.toHaveBeenCalled()
    await attachLastSignIns(all.slice(0, 1))
    expect(getUserById).toHaveBeenCalledTimes(1)
    getUserById.mockClear()
    await attachLastSignIns([{ ...all[0], status: 'overdue' }])
    expect(getUserById).not.toHaveBeenCalled()
  })
})

// Failure caught (#2553): a resigned employee R (off the roster) lists the shared login S and X; X confirmed yesterday, so grouping by the raw
// links map judged [S, X] up to date and the By guard drill-down hid active guard A (who owns S, never confirmed) while the table counted A.
describe('loadOverdueRows login ownership (#2553)', () => {
  it("a resigned employee's recently confirmed login does not hide the active guard who owns the shared login", async () => {
    profiles = [
      { ...p('S', ['guard']), last_accessibility_at: null },
      { ...p('X', ['guard']), last_accessibility_at: new Date(Date.now() - 24 * 3600 * 1000).toISOString() },
    ]
    roster = [{
      id: 'A', fullName: 'Guard A', guardCode: '1', userId: 'S', linkedUserIds: [], detachmentId: 'd1', detachmentName: 'Alpha',
    }]
    const resigned = { employeeId: 'R', primaryUserId: 'X' }
    linksMap = new Map([['S', resigned], ['X', resigned]])

    const rows = await loadOverdueRows()
    expect(rows.map((r) => [r.id, r.status, r.employeeId, r.accountIds])).toEqual([['S', 'never', 'A', ['S']]])

    // The By detachment table's own count for the same inputs equals the drill-down's.
    const { activeAccounts } = await getActiveNonAdminProfiles()
    const guards = classifyGuards(roster, activeAccounts, Date.now(), linksMap)
    expect(guards.filter((g) => g.bucket === 'never')).toHaveLength(1)
    expect(filterOverdueRowsToGuards(splitOverdueForChase(rows, { guards }), guards)).toHaveLength(1)
  })
})

// Failure caught (R1-B3, #2601): the list grouped by owner but the "Overdue now" tile and the compliance rate still grouped by the raw links
// map, so in the #2553 case the tile read 0 overdue while the list showed active guard A to chase.
describe('metrics and trend follow the list grouping (R1-B3)', () => {
  beforeEach(() => {
    profiles = [
      { ...p('S', ['guard']), last_accessibility_at: null },
      { ...p('X', ['guard']), last_accessibility_at: new Date(Date.now() - 24 * 3600 * 1000).toISOString() },
    ]
    roster = [{
      id: 'A', fullName: 'Guard A', guardCode: '1', userId: 'S', linkedUserIds: [], detachmentId: 'd1', detachmentName: 'Alpha',
    }]
    const resigned = { employeeId: 'R', primaryUserId: 'X' }
    linksMap = new Map([['S', resigned], ['X', resigned]])
  })

  it('counts the guard the list shows as overdue, over the same groups', async () => {
    const rows = await loadOverdueRows()
    const m = await loadAccessibilityMetrics()
    expect(rows).toHaveLength(1)
    expect(m.overdueCount).toBe(rows.length)
    expect(m.activeCount).toBe(2) // guard A + the unlinked login X (R is off the roster)
  })

  it('divides the trend by the same guard count', async () => {
    reportCount = 1
    const trend = await loadComplianceTrend(1)
    // One report over 2 guards is 50%; the raw links grouping counted 1 guard and said 100.
    expect(trend.failed).toBe(false)
    expect(trend.points[0].rate).toBe(50)
  })
})

// Failure caught: a count read that came back `{ error }` was turned into 0, so the strip said "Submitted today 0" on a broken read.
describe('metrics and trend say so when a read fails', () => {
  it('a failed count is null and flagged, never 0; the counts that did load stay numbers', async () => {
    reportsError = { message: 'boom' }
    const m = await loadAccessibilityMetrics()
    expect(m.submittedToday).toBeNull()
    expect(m.submittedCycle).toBeNull()
    expect(m.cycleNoChanges).toBeNull()
    expect(m.cycleWithChanges).toBeNull()
    expect(typeof m.activeCount).toBe('number')
  })

  it('a failed trend read is flagged instead of an empty line that looks like "no data yet"', async () => {
    reportsError = { message: 'boom' }
    const trend = await loadComplianceTrend(1)
    expect(trend.failed).toBe(true)
    expect(trend.points).toEqual([])
  })

  // Failure caught: the trend read every submission in one SELECT, so a busy cycle past the 1,000-row API cap was under-plotted while the page said it succeeded.
  it('each cycle point carries its own exact count, not a capped row list', async () => {
    reportCount = 1500
    const trend = await loadComplianceTrend(3)
    expect(trend.failed).toBe(false)
    expect(trend.points.map((pt) => pt.submitted)).toEqual([1500, 1500, 1500])
  })

  // Failure caught: overlapping or gapped cycle windows double-counted (or dropped) a submission on a cycle boundary in the trend.
  it('the per-cycle windows are contiguous, distinct and one cycle wide', async () => {
    await loadComplianceTrend(3)
    expect(windows).toHaveLength(3)
    const ms = windows.map((w) => [Date.parse(w.gt as string), Date.parse(w.lte as string)])
    for (const [gt, lte] of ms) expect(lte - gt).toBe(ACCESSIBILITY_CYCLE_DAYS * 24 * 60 * 60 * 1000)
    expect(ms[1][0]).toBe(ms[0][1])
    expect(ms[2][0]).toBe(ms[1][1])
  })

  // Failure caught: a { status: 0, data: null, error: null } transport failure was read as a successful empty trend.
  it('a status-0 transport failure fails the trend', async () => {
    reportsTransportDown = true
    expect(await loadComplianceTrend(2)).toEqual({ points: [], failed: true })
  })
})

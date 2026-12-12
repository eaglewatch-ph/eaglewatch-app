import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeSb } from './__tests__/digest-fake-sb'

vi.mock('server-only', () => ({}))

const loadStatsMock = vi.fn()
const loadImportStateMock = vi.fn()
const loadKpiAppFillMock = vi.fn()
vi.mock('./load', () => ({
  loadStats: (...a: unknown[]) => loadStatsMock(...a),
  loadImportState: (...a: unknown[]) => loadImportStateMock(...a),
}))
vi.mock('./kpi-fill-load', () => ({ loadKpiAppFill: (...a: unknown[]) => loadKpiAppFillMock(...a) }))

import { buildDigestPreview, nextDigestMonday } from './digest-preview'

const WEEKS = 'deployment_stat_digest_weeks'
// Every day of the previewed week still awaits its import (the usual state on a Wednesday).
const awaitingWeek = () => ["09", "10", "11", "12", "13", "14", "15"].map((d) => ({
  day: `2026-11-${d}`, awaiting: true, run_day: null, window_start: null, batch_events: null, batch_returns: null,
}))
const APP_URL = 'https://app.example.test'

beforeEach(() => {
  loadStatsMock.mockReset().mockResolvedValue([])
  loadImportStateMock.mockReset().mockResolvedValue(awaitingWeek())
  loadKpiAppFillMock.mockReset().mockResolvedValue(undefined)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('nextDigestMonday', () => {
  it('is the Monday AFTER today (PHT): a Wednesday, a Sunday and a Monday itself', () => {
    expect(nextDigestMonday('2026-11-11')).toBe('2026-11-16') // Wed
    expect(nextDigestMonday('2026-11-15')).toBe('2026-11-16') // Sun
    expect(nextDigestMonday('2026-11-16')).toBe('2026-11-23') // Mon: today's email is already out
    expect(nextDigestMonday('2026-11-09')).toBe('2026-11-16') // Mon
  })
})

describe('buildDigestPreview', () => {
  it('builds the week next Monday will email, with the COOKIE client the caller passed and today\'s numbers', async () => {
    const { sb } = fakeSb({ [WEEKS]: { data: null, error: null } })
    const res = await buildDigestPreview({ sb: sb as never, scope: 'hr', today: '2026-11-11', appUrl: APP_URL })
    expect(res.week).toEqual({ weekStart: '2026-11-09', weekEnd: '2026-11-15', prevStart: '2026-11-02', prevEnd: '2026-11-08', prev2Start: '2026-10-26' })
    expect(res.sendMonday).toBe('2026-11-16')
    expect(loadStatsMock).toHaveBeenCalledWith({ from: '2026-10-26', to: '2026-11-15' }, sb)
    expect(loadImportStateMock).toHaveBeenCalledWith('2026-10-26', '2026-11-15', sb)
    expect(loadKpiAppFillMock).toHaveBeenCalledWith(sb, '2026-11-11')
    expect(res.digest.subject).toBe('Deployment statistics + HR KPIs: 9–15 Nov (provisional)')
    expect(res.digest.html).toContain('HR KPIs')
    expect(res.digest.html).not.toContain('Accounting KPIs')
    // days after today are awaiting: the digest says provisional, and prints no zero for an uncovered import-fed line
    expect(res.digest.provisional).toBe(true)
    expect(res.digest.html).not.toMatch(/>0</)
  })

  it('the owner scope lists every department, like the real owner email', async () => {
    const { sb } = fakeSb({ [WEEKS]: { data: null, error: null } })
    const res = await buildDigestPreview({ sb: sb as never, scope: 'owner', today: '2026-11-11', appUrl: APP_URL })
    expect(res.digest.subject).toBe('Deployment statistics: 9–15 Nov (provisional)')
    for (const d of ['HR', 'Accounting', 'Deployment', 'Discipline', 'Operations']) expect(res.digest.html).toContain(`${d} KPIs`)
  })

  it('is read-only: it only SELECTs the previous stored week of THAT scope and never writes', async () => {
    const { sb, calls } = fakeSb({ [WEEKS]: { data: null, error: null } })
    await buildDigestPreview({ sb: sb as never, scope: 'hr', today: '2026-11-11', appUrl: APP_URL })
    expect(calls.map((c) => `${c.table}.${c.op}`)).toEqual([`${WEEKS}.select`, `${WEEKS}.eq`, `${WEEKS}.eq`, `${WEEKS}.maybeSingle`])
    expect(calls.filter((c) => c.op === 'eq').map((c) => c.args)).toEqual([['week_start', '2026-11-02'], ['scope', 'hr']])
    expect(Object.keys(sb)).toEqual(['from']) // no rpc, no auth, no storage: nothing else to call
  })

  it('shows the restatement section from the stored previous week of that scope', async () => {
    const stored = { this: [{ key: 'active_workforce', label: 'Active workforce', valueText: '1,111', provisional: false, coveredThrough: null }], prev: [] }
    loadStatsMock.mockResolvedValue([
      { day: '2026-11-08', metric_key: 'guard_balance', dim: 'active_workforce', value: 1234, source: 'app' },
    ])
    const { sb } = fakeSb({ [WEEKS]: { data: { figures: stored }, error: null } })
    const res = await buildDigestPreview({ sb: sb as never, scope: 'owner', today: '2026-11-11', appUrl: APP_URL })
    expect(res.digest.html).toContain("Changed since last week's email")
    expect(res.digest.html).toContain('emailed 1,111')
  })

  it.each(['PGRST205', '42P01'])('missing tables (%s): the preview still renders, with no restatement section and no error log', async (code) => {
    const { sb } = fakeSb({ [WEEKS]: { data: null, error: { code, message: 'relation does not exist' } } })
    const res = await buildDigestPreview({ sb: sb as never, scope: 'hr', today: '2026-11-11', appUrl: APP_URL })
    expect(res.digest.html).not.toContain("Changed since last week's email")
    expect(res.digest.subject).toContain('HR KPIs')
    expect(console.error).not.toHaveBeenCalled()
  })

  it('any other read error of the previous week: constant log, still renders without the section', async () => {
    const { sb } = fakeSb({ [WEEKS]: { data: null, error: { code: '42501', message: 'private detail' } } })
    const res = await buildDigestPreview({ sb: sb as never, scope: 'hr', today: '2026-11-11', appUrl: APP_URL })
    expect(res.digest.html).not.toContain("Changed since last week's email")
    expect(console.error).toHaveBeenCalledWith('[stats-digest] preview restatement read failed')
  })

  it('a stored row with malformed figures is treated as none', async () => {
    const { sb } = fakeSb({ [WEEKS]: { data: { figures: { this: 'nope' } }, error: null } })
    const res = await buildDigestPreview({ sb: sb as never, scope: 'hr', today: '2026-11-11', appUrl: APP_URL })
    expect(res.digest.html).not.toContain("Changed since last week's email")
  })
})

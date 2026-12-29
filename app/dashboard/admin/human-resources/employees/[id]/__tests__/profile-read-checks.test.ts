import { describe, it, expect, vi } from 'vitest'

// The profile's history loaders must treat a reply that never reached the server ({ data: null, error: null, status: 0 }) as an
// unsuccessful read, not as an empty history. Reverting the readFailed checks would show an empty tab / a false "0 reports".
const state = vi.hoisted(() => ({
  byTable: {} as Record<string, { data: unknown; error: unknown; status: number }>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['eq', 'neq', 'gte', 'lte', 'order', 'in', 'range']) chain[m] = () => chain
      let columns = ''
      chain.select = (asked: string) => { columns = asked; return chain }
      chain.then = (ok: (v: unknown) => unknown) => {
        const reply = state.byTable[table]
        // The site embed comes back only when the read asks for it.
        const data = Array.isArray(reply?.data) && !columns.includes('dtr_filing_start_date')
          ? reply.data.map((r) => ({ ...(r as object), detachments: undefined }))
          : reply?.data
        return Promise.resolve(reply && { ...reply, data }).then(ok)
      }
      return chain
    },
  })),
}))

import { listMovementHistoryYears, listMovementHistoryEvents } from '../movement-history/queries'
import { loadDutyHistory } from '../duty-history/queries'
import { accessibilityStatusFailed } from '../read-status'
import { listAppraisals } from '../appraisals/queries'
import { listBackgroundInvestigations } from '../background-investigation/queries'
import { listUniformReleases } from '../uniform-releases/queries'
import { listWorkExperience } from '../work-experience/queries'

const NETWORK_LOSS = { data: null, error: null, status: 0 }
const EMPTY_OK = { data: [], error: null, status: 200 }

describe('movement history reads', () => {
  it('throws when the reply never reached the server', async () => {
    state.byTable = { guard_movement_reports: NETWORK_LOSS }
    await expect(listMovementHistoryYears('g1')).rejects.toThrow()
    await expect(listMovementHistoryEvents('g1', 2026)).rejects.toThrow()
  })
  it('an empty list with status 200 is a legitimate empty history', async () => {
    state.byTable = { guard_movement_reports: EMPTY_OK }
    await expect(listMovementHistoryYears('g1')).resolves.toEqual([])
    await expect(listMovementHistoryEvents('g1', 2026)).resolves.toEqual([])
  })
})

describe('duty history leave read', () => {
  it('throws when only the leave reply never reached the server', async () => {
    state.byTable = { dtr_entries: EMPTY_OK, guard_movement_reports: NETWORK_LOSS }
    await expect(loadDutyHistory('g1', 2026)).rejects.toThrow()
  })
  it('no leave rows with status 200 loads normally', async () => {
    state.byTable = { dtr_entries: EMPTY_OK, guard_movement_reports: EMPTY_OK }
    await expect(loadDutyHistory('g1', 2026)).resolves.toMatchObject({ availableYears: [2026] })
  })
  // Failure caught: the loader not passing each duty site's filing start through, so the calendar shows a day off at a site
  // that was not filing, or none anywhere.
  it('shows an unfiled day off only where the site of the next duty was filing', async () => {
    const duty = (work_date: string, start: string | null) =>
      ({ work_date, status: 'present', is_undertime: false, detachments: { dtr_filing_start_date: start } })
    state.byTable = {
      dtr_entries: { data: [duty('2025-03-02', '2025-01-01'), duty('2025-03-04', '2025-01-01'), duty('2025-03-06', null)], error: null, status: 200 },
      guard_movement_reports: EMPTY_OK,
    }
    const { perDay } = await loadDutyHistory('g1', 2025)
    expect(perDay.filter((d) => d.status === 'unfiled_off').map((d) => d.date)).toEqual(['2025-03-03'])
  })
})

describe('accessibilityStatusFailed', () => {
  const emp = { error: null, status: 200 }
  it('a head count with no count is unavailable, not zero reports', () => {
    expect(accessibilityStatusFailed(emp, { error: null, status: 200, count: null })).toBe(true)
  })
  it('a count of 0 with status 200 is a successful zero', () => {
    expect(accessibilityStatusFailed(emp, { error: null, status: 200, count: 0 })).toBe(false)
  })
  it('an unreachable employee or count read is unavailable', () => {
    expect(accessibilityStatusFailed({ error: null, status: 0 }, { error: null, status: 200, count: 0 })).toBe(true)
    expect(accessibilityStatusFailed(emp, { error: null, status: 0, count: 0 })).toBe(true)
  })
})

// The four record tabs show a load-failed alert for `null`. A reader that returned [] for a lost reply would show "No ... on file" and
// an Add form for a list that never loaded; one that threw would take the whole profile down.
describe.each([
  ['appraisals', 'employee_appraisals', listAppraisals],
  ['background investigations', 'employee_background_investigations', listBackgroundInvestigations],
  ['uniform releases', 'uniform_releases', listUniformReleases],
  ['work experience', 'employee_work_experience', listWorkExperience],
] as const)('%s record read', (_name, table, list) => {
  it('a reply that never reached the server (status 0, no error) is null, not an empty list', async () => {
    state.byTable = { [table]: NETWORK_LOSS }
    await expect(list('e1')).resolves.toBeNull()
  })
  it('a returned error is null', async () => {
    state.byTable = { [table]: { data: null, error: { code: '42501' }, status: 403 } }
    await expect(list('e1')).resolves.toBeNull()
  })
  it('an empty reply with status 200 is a real empty list', async () => {
    state.byTable = { [table]: EMPTY_OK }
    await expect(list('e1')).resolves.toEqual([])
  })
})

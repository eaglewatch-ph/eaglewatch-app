// loadExperienceData: a database error on a read the figures depend on must throw ExperienceReadError, never come back as an
// empty result (which the page would render as 0 years, no milestones, "Unknown" names and an empty detachment filter).
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-16' }))

import { loadExperienceData } from './load'
import { ExperienceReadError } from './read-error'

type Res = { data?: unknown; error?: unknown; count?: number | null; status?: number }
const ok = (data: unknown = []): Res => ({ data, error: null, status: 200 })
const bad: Res = { data: null, error: { code: 'XX000', message: 'boom with row data' } }

// A thenable query builder: every chained call returns itself; awaiting it gives the table's `plain` result, and
// `.range()` (what fetchAllRows ends with) gives the `paged` result.
function fakeAdmin(cfg: {
  facts?: Res
  factsFor?: Res
  detachments?: Res
  episodes?: Res
  employees?: Res
  undated?: Res
}) {
  const query = (plain: Res, paged: Res = plain) => {
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'in', 'gte', 'neq', 'eq', 'or', 'order']) q[m] = () => q
    q.range = async () => paged
    q.then = (resolve: (r: Res) => unknown) => Promise.resolve(plain).then(resolve)
    return q
  }
  return {
    rpc: vi.fn(async (name: string) => (name === 'get_guard_experience_facts_for' ? cfg.factsFor ?? ok() : cfg.facts ?? ok())),
    from: (table: string) => {
      if (table === 'detachments') return query(cfg.detachments ?? ok())
      if (table === 'employees') return query(cfg.employees ?? ok())
      // Episodes: the paged reads use `.range`; the head-only undated count is awaited directly.
      return query(cfg.undated ?? { data: null, error: null, count: 0 }, cfg.episodes ?? ok())
    },
  }
}

const load = (cfg: Parameters<typeof fakeAdmin>[0], opts?: Parameters<typeof loadExperienceData>[1]) => loadExperienceData(fakeAdmin(cfg) as never, opts)

describe('loadExperienceData read errors', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

  it('whole-company facts RPC error throws ExperienceReadError (not facts: [])', async () => {
    await expect(load({ facts: bad })).rejects.toBeInstanceOf(ExperienceReadError)
  })

  it('an error-less status 0 reply (request never reached the server) throws, not facts: []', async () => {
    await expect(load({ facts: { data: null, error: null, status: 0 } })).rejects.toBeInstanceOf(ExperienceReadError)
  })

  it('scoped facts RPC error throws ExperienceReadError', async () => {
    await expect(load({ factsFor: bad }, { factsScope: 'episode-guards' })).rejects.toBeInstanceOf(ExperienceReadError)
  })

  it('detachments read error throws ExperienceReadError (not "Unknown" names)', async () => {
    await expect(load({ detachments: bad })).rejects.toBeInstanceOf(ExperienceReadError)
  })

  it('an episode read error is re-thrown as ExperienceReadError', async () => {
    await expect(load({ episodes: bad })).rejects.toMatchObject({ name: 'ExperienceReadError', read: 'employee_employment_episodes' })
  })

  it('a guard-label chunk error throws ExperienceReadError', async () => {
    const episode = { employee_id: 'e1', start_date: '2026-11-01', end_date: null, exit_reason: null, detachment_id: null }
    await expect(load({ episodes: ok([episode]), employees: bad })).rejects.toMatchObject({ read: 'employees' })
  })

  it('logs the read key and code only, never the database message', async () => {
    await load({ facts: bad }).catch(() => {})
    expect(console.error).toHaveBeenCalledWith('[experience] read error', { read: 'get_guard_experience_facts', code: 'XX000' })
  })

  it('healthy reads resolve, and an undated-count read error still degrades to 0', async () => {
    const data = await load({ undated: { data: null, error: { code: 'XX000' }, count: null } })
    expect(data.undatedExitCount).toBe(0)
    expect(data.today).toBe('2026-12-16')
  })
})

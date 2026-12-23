import { describe, expect, it, vi } from 'vitest'

// The failure caught: a read that did not load was ignored, so a cancelled movement's exit stayed in the "Record" list (its button
// opens a read-only page), or guards and sites showed as "Unknown", on the screen and in the CSV, as if that were the data.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-23' }))

import { loadSubReasonWorklist } from '../data'
import { FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'

const ROWS: Record<string, unknown[]> = {
  employee_employment_episodes: [
    { id: 'ep-1', employee_id: 'emp-1', end_date: '2026-12-10', exit_reason: 'resigned', detachment_id: 'det-1', exit_movement_id: 'mv-1' },
  ],
  guard_movement_reports: [{ id: 'mv-1', review_status: 'cancelled' }],
  employees: [{ id: 'emp-1', full_name: 'Sample Guard One', guard_code: 'DEMO-001' }],
  detachments: [{ id: 'det-1', name: 'Demo Store' }],
}

/** A service-role client whose reads all work, except the one table named. */
function admin(broken?: string) {
  return {
    from(table: string) {
      const result = table === broken
        ? { data: null, error: { code: '57014', message: 'timeout' }, status: 500 }
        : { data: ROWS[table], error: null, status: 200 }
      const query: Record<string, unknown> = {}
      for (const method of ['select', 'in', 'is', 'gte', 'or', 'order', 'range']) query[method] = () => query
      query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve)
      return query
    },
  } as never
}

describe('loadSubReasonWorklist', () => {
  it('puts an exit whose movement was cancelled in the no-movement list when every read works', async () => {
    const out = await loadSubReasonWorklist(admin())
    expect(out.recordable).toEqual([])
    expect(out.unlinked).toMatchObject([{ episodeId: 'ep-1', name: 'Sample Guard One', detachment: 'Demo Store', movementId: null }])
  })

  it.each(['guard_movement_reports', 'employees', 'detachments'])('rejects with FetchAllRowsError when the %s read fails', async (table) => {
    await expect(loadSubReasonWorklist(admin(table))).rejects.toBeInstanceOf(FetchAllRowsError)
  })
})

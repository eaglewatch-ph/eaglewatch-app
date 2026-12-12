import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeProfilesDb } from '@/lib/__tests__/helpers/fake-profiles-db'
import type { RequestRecordsParams } from './records-params'

// The queue row carries `approval_snapshot`: the RAW start_date / end_date / reason columns, next to the display-normalised `reason` /
// `end_date` ('' -> null). Approve sends the raw values back so the server compares what the admin actually saw (Codex R1 P2-3).

let db: ReturnType<typeof createFakeProfilesDb>
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db.client) }))
vi.mock('@/lib/movements/resolve-user-names', () => ({ resolveUserNames: vi.fn(async () => new Map()) }))
vi.mock('./queries', () => ({ getCoguardVoteSummaries: vi.fn(async () => new Map()) }))

import { loadRequestRecords } from './records-query'

const params = { q: '', type: '', status: '', startDate: '', endDate: '', page: 1, pageSize: 50, sort: null } as unknown as RequestRecordsParams

const raw = (id: string, over: Record<string, unknown>) => ({
  id, request_type: 'vacation_leave', status: 'pending', subject_guard_id: 'g-1', detachment_id: 'd-1',
  start_date: '2026-10-10', end_date: null, reason: null, filed_at: '2026-10-08T00:00:00Z', created_at: '2026-10-08T00:00:00Z',
  date_submitted: '2026-10-08', filing_supervisor_id: 'u-sup', ...over,
})

beforeEach(() => {
  db = createFakeProfilesDb(
    [{ id: 'u-sup', roles: ['supervisor'] }],
    {
      v_guard_request_queue: [
        raw('r-empty', { reason: '', end_date: null }),
        raw('r-text', { reason: 'family leave', end_date: '2026-10-12' }),
        raw('r-null', { reason: null, end_date: null }),
      ],
    },
  )
})

describe('loadRequestRecords approval_snapshot', () => {
  it("keeps '' and a null end_date RAW while the display fields are normalised", async () => {
    const { rows } = await loadRequestRecords({ params, scopeIds: ['d-1'] })
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(byId['r-empty'].approval_snapshot).toEqual({ start_date: '2026-10-10', end_date: null, reason: '' })
    expect(byId['r-empty'].reason).toBeNull()   // the display field is normalised
    expect(byId['r-text'].approval_snapshot).toEqual({ start_date: '2026-10-10', end_date: '2026-10-12', reason: 'family leave' })
    expect(byId['r-null'].approval_snapshot).toEqual({ start_date: '2026-10-10', end_date: null, reason: null })
  })
})

// Issue #55: the supervisor portal has no edit time. `created_at` differs from `filed_at` on a back-dated filing, and showing it under
// an "Edited" label (table cell and the shared expanded panel) told supervisors the request had been edited when it had not.
describe('loadRequestRecords updated_at', () => {
  it('never reports an edit time, even when created_at differs from filed_at', async () => {
    db = createFakeProfilesDb(
      [{ id: 'u-sup', roles: ['supervisor'] }],
      { v_guard_request_queue: [raw('r-backdated', { filed_at: '2026-10-06T00:00:00Z', created_at: '2026-10-08T03:00:00Z' })] },
    )
    const { rows } = await loadRequestRecords({ params, scopeIds: ['d-1'] })
    expect(rows[0].updated_at).toBeNull()
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

// The experience view and the open episode are read with the service role, so the employee id is the only limit on
// them. Synthetic fixtures only.

type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  admin: null as unknown,
  reads: [] as { client: string; table: string; eqs: unknown[][] }[],
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-09-10' }))

import { getGuardServiceSnapshot } from '../service-milestone'

const TABLES: Record<string, Row[]> = {
  v_guard_experience_days: [
    { employee_id: 'emp-other', ew_days: 9000, has_usable_start: true },
    { employee_id: 'emp-1', ew_days: 900, has_usable_start: true },
  ],
  employee_employment_episodes: [
    { employee_id: 'emp-other', start_date: '2001-01-01', exit_reason: null },
    { employee_id: 'emp-1', start_date: '2023-03-01', exit_reason: null },
  ],
  experience_milestone_awards: [{ employee_id: 'emp-1', milestone_years: 1, status: 'awarded' }],
}

// Each client serves only the tables it is meant to read; a read on the wrong one throws.
function fakeClient(client: 'session' | 'admin', serves: string[]) {
  return {
    from: (table: string) => {
      if (!serves.includes(table)) throw new Error(`${table} read on the ${client} client`)
      const read = { client, table, eqs: [] as unknown[][] }
      h.reads.push(read)
      const rows = () => TABLES[table].filter((r) => read.eqs.every(([col, v]) => r[col as string] === v))
      const q: Record<string, unknown> = {
        select: () => q,
        eq: (col: string, v: unknown) => { read.eqs.push([col, v]); return q },
        is: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        then: (res: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(res),
      }
      return q
    },
  }
}

beforeEach(() => {
  h.reads = []
  h.admin = fakeClient('admin', ['v_guard_experience_days', 'employee_employment_episodes'])
})

describe('getGuardServiceSnapshot clients', () => {
  // Catches: another person's service on the card, or the awards read moving off the guard's own session.
  it('reads the given employee only, and keeps awards on the session client', async () => {
    const snapshot = await getGuardServiceSnapshot(fakeClient('session', ['experience_milestone_awards']), 'emp-1')
    expect(snapshot).toMatchObject({ years: 3, awardedMilestoneYears: 1 })
    expect(h.reads.map((r) => [r.client, r.table])).toEqual([
      ['admin', 'v_guard_experience_days'],
      ['admin', 'employee_employment_episodes'],
      ['session', 'experience_milestone_awards'],
    ])
    for (const r of h.reads) expect(r.eqs).toContainEqual(['employee_id', 'emp-1'])
  })
})

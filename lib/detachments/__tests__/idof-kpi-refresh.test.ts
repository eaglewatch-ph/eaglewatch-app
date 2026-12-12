// Wiring of refreshIdofKpiSnapshots step 4: today's Deployed value comes from the live pooled on-duty rule over the
// employees read, and a failed employees read fails the whole refresh instead of upserting a wrong/zero Deployed.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/datetime/pht', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/datetime/pht')>()),
  todayPHT: () => '2026-10-14',
}))

import { refreshIdofKpiSnapshots, DEPLOYED_KEY } from '../idof-kpi-snapshot'

type Row = Record<string, unknown>
type Upsert = { kpi_key: string; day: string; value: number | null }

/** A fake service-role client: every table pages through .range() (fetchAllRows); the main-office lookup uses
 *  .maybeSingle(); upserts are recorded. `failTable` makes that table's reads return a PostgREST error. */
function fakeAdmin(tables: Record<string, Row[]>, failTable?: string) {
  const upserts: Upsert[] = []
  const admin = {
    upserts,
    from(table: string) {
      const rows = tables[table] ?? []
      const failed = table === failTable
      const result = (data: unknown) => (failed ? { data: null, error: { message: 'boom' }, status: 500 } : { data, error: null, status: 200 })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const q: any = {}
      for (const m of ['select', 'in', 'gte', 'lte', 'lt', 'or', 'eq', 'order']) q[m] = () => q
      q.range = async (from: number, to: number) => result(rows.slice(from, to + 1))
      q.maybeSingle = async () => result(rows[0] ?? null)
      q.upsert = async (chunk: Upsert[]) => { upserts.push(...chunk); return { error: null } }
      return q
    },
  }
  return admin
}

const emp = (id: string, detachment_id: string | null, employee_type: string, status: string) => ({ id, detachment_id, employee_type, status })

describe('refreshIdofKpiSnapshots — step 4 (Deployed)', () => {
  it("upserts today's Deployed from the live on-duty rule over the employees read, with the SA main-office rule and active-only scope", async () => {
    const admin = fakeAdmin({
      // The fake ignores filters; maybeSingle() returns the first row, so the main office is listed first.
      detachments: [{ id: 'office', is_main_office: true }, { id: 'd1' }],
      employees: [
        emp('g1', 'd1', 'guard', 'on_duty'), emp('g2', 'd1', 'guard', 'borrowed'),
        emp('sa-office', 'office', 'sa', 'on_duty'),   // SA at the main office counts
        emp('sa-site', 'd1', 'sa', 'on_duty'),         // SA at a client site does not
        emp('g-gone', 'd-inactive', 'guard', 'on_duty'), // inactive / unknown detachment does not
      ],
    })
    const result = await refreshIdofKpiSnapshots(admin)
    const today = admin.upserts.filter((u) => u.kpi_key === DEPLOYED_KEY && u.day === '2026-10-14')
    expect(today).toEqual([{ kpi_key: DEPLOYED_KEY, day: '2026-10-14', value: 3 }])
    // Past days with no demand snapshots stay honest gaps (null), not zero.
    const past = admin.upserts.filter((u) => u.kpi_key === DEPLOYED_KEY && u.day !== '2026-10-14')
    expect(past.length).toBe(60)
    expect(past.every((u) => u.value === null)).toBe(true)
    expect(result).toMatchObject({ ok: true, deployedDaysWritten: 61 })
  })

  it('a failed employees read throws and upserts nothing (never a zero Deployed)', async () => {
    const admin = fakeAdmin({ detachments: [{ id: 'd1' }], employees: [emp('g1', 'd1', 'guard', 'on_duty')] }, 'employees')
    await expect(refreshIdofKpiSnapshots(admin)).rejects.toThrow()
    expect(admin.upserts).toEqual([])
  })
})

import { describe, it, expect } from 'vitest'
import { seed, revert, licenceDays, EXAMPLES, NO_DATE_GUARDS, RECORD_ID, SUBMISSION_ID } from '../guides/world/licences.mjs'
import { GUARDS, GUIDE_ADMIN, STORY_CAPTURE_SECTIONS, STORY_SEED_SECTIONS, addDays } from '../guides/guide-world.mjs'

// The Licences section sets guards' licence dates and one pending renewal. A fake client records the writes;
// the database itself is not available.

type Call = { table: string; op: string; args: unknown[] }

function fakeClient() {
  const calls: Call[] = []
  const sb = {
    from(table: string) {
      const chain: unknown = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (resolve: (v: { error: null }) => void) => resolve({ error: null })
          if (prop === 'single') return () => Promise.resolve({ data: { id: 'type-1' }, error: null })
          return (...args: unknown[]) => { calls.push({ table, op: prop, args }); return chain }
        },
      })
      return chain
    },
  }
  const run = async (label: string, p: PromiseLike<{ error: { message: string } | null }>) => {
    const { error } = await p
    if (error) throw new Error(`[guides] ${label}: ${error.message}`)
  }
  return { sb, run, calls }
}

const today = '2026-11-17'
const dateUpdates = (calls: Call[]) => calls.filter((c) => c.table === 'employees' && c.op === 'update')
const idsOf = (calls: Call[], i: number) => (calls[i + 1].args as [string, string[]])[1]

describe('licences section', () => {
  it('is not a story section, so it works on any day of a cut-off', () => {
    expect(STORY_SEED_SECTIONS).not.toContain('licences')
    expect(STORY_CAPTURE_SECTIONS).not.toContain('licences')
  })

  it('uses only the guide world\'s own people and fixed ids', () => {
    const roster = new Set(GUARDS.map((g) => g.employeeId))
    for (const e of Object.values(EXAMPLES)) expect(roster.has(e.guard.employeeId)).toBe(true)
    for (const g of NO_DATE_GUARDS) expect(roster.has(g.employeeId)).toBe(true)
    // pii-ok: a UUID template (fixed v4 groups), not a Pag-IBIG number
    expect(SUBMISSION_ID).toMatch(/^61de[0-9a-f]{4}-0000-4000-8000-[0-9a-f]{12}$/)
    // pii-ok: a UUID template (fixed v4 groups), not a Pag-IBIG number
    expect(RECORD_ID).toMatch(/^61de[0-9a-f]{4}-0000-4000-8000-[0-9a-f]{12}$/)
    expect(new Set([...Object.values(EXAMPLES).map((e) => e.guard), ...NO_DATE_GUARDS]).size).toBe(Object.keys(EXAMPLES).length + NO_DATE_GUARDS.length)
  })

  it('places the examples: one expired, one expiring inside 30 days, one in review, and guards with no date', () => {
    expect(EXAMPLES.expired.days).toBeLessThan(0)
    expect(EXAMPLES.expiringSoon.days).toBeGreaterThanOrEqual(0)
    expect(EXAMPLES.expiringSoon.days).toBeLessThanOrEqual(30)
    expect(EXAMPLES.expiringMonth.days).toBeLessThanOrEqual(30)
    expect(EXAMPLES.inReview.days).toBeLessThan(0)
    for (const g of NO_DATE_GUARDS) expect(licenceDays(g)).toBeNull()
  })

  it('keeps every other guard out of the 30-day windows (and dated, so only the named guards have no date)', () => {
    const named = new Set([...Object.values(EXAMPLES).map((e) => e.guard), ...NO_DATE_GUARDS])
    for (const g of GUARDS.filter((x) => !named.has(x))) {
      const days = licenceDays(g)
      expect(days, g.fullName).not.toBeNull()
      expect(days as number, g.fullName).toBeGreaterThanOrEqual(75)
    }
  })

  it('seeds every guard\'s date relative to today, the in-review guard\'s pending submission and its marker', async () => {
    const { sb, run, calls } = fakeClient()
    await seed({ sb, run, today })
    const updates = dateUpdates(calls)
    const dated = new Map<string, string | null>()
    calls.forEach((c, i) => {
      if (c.table === 'employees' && c.op === 'update') {
        const value = (c.args[0] as { license_expiry_date: string | null }).license_expiry_date
        for (const id of idsOf(calls, i)) dated.set(id, value)
      }
    })
    expect(updates.length).toBeGreaterThan(0)
    expect(dated.size).toBe(GUARDS.length)
    expect(dated.get(EXAMPLES.expired.guard.employeeId)).toBe(addDays(today, EXAMPLES.expired.days))
    expect(dated.get(EXAMPLES.expiringSoon.guard.employeeId)).toBe(addDays(today, EXAMPLES.expiringSoon.days))
    for (const g of NO_DATE_GUARDS) expect(dated.get(g.employeeId)).toBeNull()

    const sub = calls.find((c) => c.table === 'doc201_renewal_submissions' && c.op === 'upsert')!
    const subRow = (sub.args[0] as Record<string, unknown>[])[0]
    expect(subRow).toMatchObject({ id: SUBMISSION_ID, employee_id: EXAMPLES.inReview.guard.employeeId, status: 'pending', submitted_by: GUIDE_ADMIN.userId })
    const rec = calls.find((c) => c.table === 'employee_document_records' && c.op === 'upsert')!
    expect((rec.args[0] as Record<string, unknown>[])[0]).toMatchObject({ id: RECORD_ID, pending_renewal_id: SUBMISSION_ID })
    // the submission is written before the record that points at it
    expect(calls.indexOf(sub)).toBeLessThan(calls.indexOf(rec))
  })

  it('revert removes the record, the submission and every date the seed set', async () => {
    const seeded = fakeClient()
    await seed({ sb: seeded.sb, run: seeded.run, today })
    const reverted = fakeClient()
    await revert({ sb: reverted.sb, run: reverted.run })
    const del = (calls: Call[], table: string) => calls.some((c) => c.table === table && c.op === 'delete')
    expect(del(reverted.calls, 'employee_document_records')).toBe(true)
    expect(del(reverted.calls, 'doc201_renewal_submissions')).toBe(true)
    const seededIds = new Set<string>()
    seeded.calls.forEach((c, i) => { if (c.table === 'employees' && c.op === 'update') idsOf(seeded.calls, i).forEach((id) => seededIds.add(id)) })
    const clearIdx = reverted.calls.findIndex((c) => c.table === 'employees' && c.op === 'update')
    expect(reverted.calls[clearIdx].args[0]).toEqual({ license_expiry_date: null })
    expect(new Set(idsOf(reverted.calls, clearIdx))).toEqual(seededIds)
    // the marker's record goes before the submission it points at
    expect(reverted.calls.findIndex((c) => c.table === 'employee_document_records' && c.op === 'delete'))
      .toBeLessThan(reverted.calls.findIndex((c) => c.table === 'doc201_renewal_submissions' && c.op === 'delete'))
  })
})

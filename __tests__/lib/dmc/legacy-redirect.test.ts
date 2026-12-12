import { describe, it, expect } from 'vitest'
import { resolveLegacyDmcPeriodCode } from '@/lib/dmc/legacy-redirect'

// Minimal in-memory stand-in for the Supabase builder: eq / lte / gte filter, order sorts, limit caps.
type Row = Record<string, string | null>
function fakeDb(tables: Record<string, Row[]>, failing: string[] = []) {
  return {
    from(table: string) {
      let rows = [...(tables[table] ?? [])]
      let cols = ''
      const q: any = {
        select(c: string) { cols = c; return q },
        eq(col: string, v: string) { rows = rows.filter((r) => r[col] === v); return q },
        lte(col: string, v: string) { rows = rows.filter((r) => (r[col] as string) <= v); return q },
        gte(col: string, v: string) { rows = rows.filter((r) => (r[col] as string) >= v); return q },
        order(col: string) { rows.sort((a, b) => String(a[col]).localeCompare(String(b[col]))); return q },
        limit(n: number) { rows = rows.slice(0, n); return q },
        async maybeSingle() {
          if (failing.includes(table)) return { data: null, error: { message: 'timeout' } }
          const r = rows[0]
          if (!r) return { data: null, error: null }
          return { data: Object.fromEntries(cols.split(',').map((c) => [c.trim(), r[c.trim()]])), error: null }
        },
      }
      return q
    },
  }
}

// Period code 2126 exists in two batches with different dates (as in prod); batch A's row is listed first,
// so an any-batch containment lookup would hand batch B's store batch A's code.
const periods: Row[] = [
  { batch_id: 'A', period_code: '2130', start_date: '2026-11-05', end_date: '2026-11-28' },
  { batch_id: 'A', period_code: '2125', start_date: '2026-11-01', end_date: '2026-11-15' },
  { batch_id: 'A', period_code: '2126', start_date: '2026-11-16', end_date: '2026-11-30' },
  { batch_id: 'B', period_code: '2126', start_date: '2026-10-26', end_date: '2026-11-10' },
  { batch_id: 'B', period_code: '2127', start_date: '2026-11-11', end_date: '2026-11-25' },
]
const args = { detachmentId: 'det-1', periodStart: '2026-11-11', periodEnd: '2026-11-25' }

describe('resolveLegacyDmcPeriodCode', () => {
  it("resolves the period inside the store's own batch, not another batch's same-dated period", async () => {
    const db = fakeDb({ detachments: [{ id: 'det-1', batch_id: 'B' }], payroll_periods: periods })
    expect(await resolveLegacyDmcPeriodCode(db, args)).toBe('2127')
  })

  it('returns null when the store has a batch but none of its periods contains the start date', async () => {
    const db = fakeDb({ detachments: [{ id: 'det-1', batch_id: 'B' }], payroll_periods: periods })
    expect(await resolveLegacyDmcPeriodCode(db, { ...args, periodStart: '2027-03-01', periodEnd: '2027-03-15' })).toBeNull()
  })

  it('for a store with no batch, falls back to the any-batch lookup so the DMC page can explain the missing batch', async () => {
    const db = fakeDb({ detachments: [{ id: 'det-1', batch_id: null }], payroll_periods: periods })
    expect(await resolveLegacyDmcPeriodCode(db, args)).not.toBeNull()
  })

  // A failed store read is not "store has no batch": the any-batch fallback would hand a batch-B store batch A's code.
  it('returns null (never another batch\'s code) when the store read fails', async () => {
    const db = fakeDb({ detachments: [{ id: 'det-1', batch_id: 'B' }], payroll_periods: periods }, ['detachments'])
    expect(await resolveLegacyDmcPeriodCode(db, args)).toBeNull()
  })

  it('returns null when the store row does not exist', async () => {
    const db = fakeDb({ detachments: [], payroll_periods: periods })
    expect(await resolveLegacyDmcPeriodCode(db, args)).toBeNull()
  })

  it('returns null when the batch period read fails', async () => {
    const db = fakeDb({ detachments: [{ id: 'det-1', batch_id: 'B' }], payroll_periods: periods }, ['payroll_periods'])
    expect(await resolveLegacyDmcPeriodCode(db, args)).toBeNull()
  })
})

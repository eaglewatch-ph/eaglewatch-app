import { describe, it, expect } from 'vitest'
import { countPriorRealAwol, ordinalAwol, loadPriorAwolCounts, type CaseOutcomeRow } from './repeat-awol'

const rows = (xs: Array<{ outcome: string | null; closed_at: string | null }>): CaseOutcomeRow[] =>
  xs.map((x, i) => ({ id: String(i), outcome: x.outcome, closed_at: x.closed_at }))

describe('countPriorRealAwol', () => {
  it('counts only closed returned/permanent cases', () => {
    expect(countPriorRealAwol(rows([
      { outcome: 'returned', closed_at: '2026-01-01' },
      { outcome: 'permanent', closed_at: '2026-02-01' },
      { outcome: 'cleared', closed_at: '2026-03-01' },   // excluded (false positive)
      { outcome: null, closed_at: null },                 // excluded (open)
    ]))).toBe(2)
  })
  it('is 0 when no prior real cases', () => {
    expect(countPriorRealAwol(rows([{ outcome: 'cleared', closed_at: '2026-03-01' }]))).toBe(0)
    expect(countPriorRealAwol([])).toBe(0)
  })
})

describe('ordinalAwol', () => {
  it('renders the Nth label for the current case given prior count', () => {
    expect(ordinalAwol(0)).toBe('1st AWOL')
    expect(ordinalAwol(1)).toBe('2nd AWOL')
    expect(ordinalAwol(2)).toBe('3rd AWOL')
    expect(ordinalAwol(3)).toBe('4th AWOL')
    expect(ordinalAwol(10)).toBe('11th AWOL')
  })
  it('flags repeat only when prior >= 1', () => {
    expect(ordinalAwol(0)).toBe('1st AWOL') // not a repeat
  })
})

describe('loadPriorAwolCounts', () => {
  // Minimal fake of the PostgREST builder chain `.from().select().in().not()`
  // used by the loader — returns all seeded rows whose employee_id is in the
  // requested chunk, mirroring `.in('employee_id', chunk)`.
  const fakeClient = (allRows: CaseOutcomeRow[]) => ({
    from: (_table: string) => ({
      select: (_cols: string) => ({
        in: (_col: string, chunk: string[]) => ({
          not: (_col2: string, _op: string, _val: unknown) =>
            Promise.resolve({ data: allRows.filter(r => chunk.includes(r.employee_id!)) }),
        }),
      }),
    }),
  })

  it('returns an empty map for empty input without querying', async () => {
    const result = await loadPriorAwolCounts(fakeClient([]), [])
    expect(result.size).toBe(0)
  })

  it('groups rows by employee_id and applies countPriorRealAwol per guard', async () => {
    const rows: CaseOutcomeRow[] = [
      { id: '1', employee_id: 'emp-a', outcome: 'returned', closed_at: '2026-01-01' },
      { id: '2', employee_id: 'emp-a', outcome: 'permanent', closed_at: '2026-02-01' },
      { id: '3', employee_id: 'emp-a', outcome: 'cleared', closed_at: '2026-03-01' },
      { id: '4', employee_id: 'emp-b', outcome: 'returned', closed_at: '2026-01-15' },
    ]
    const result = await loadPriorAwolCounts(fakeClient(rows), ['emp-a', 'emp-b', 'emp-c'])
    expect(result.get('emp-a')).toBe(2)
    expect(result.get('emp-b')).toBe(1)
    expect(result.has('emp-c')).toBe(false) // no closed real cases → absent, not 0
  })

  it('throws when a chunk read fails, never an empty map (a repeat-AWOL guard would look like a first-timer)', async () => {
    const failing = {
      from: () => ({ select: () => ({ in: () => ({ not: () => Promise.resolve({ data: null, error: { message: 'boom' } }) }) }) }),
    }
    await expect(loadPriorAwolCounts(failing, ['emp-a'])).rejects.toThrow('boom')
  })

  it('dedupes the input employee id list', async () => {
    const rows: CaseOutcomeRow[] = [
      { id: '1', employee_id: 'emp-a', outcome: 'returned', closed_at: '2026-01-01' },
    ]
    const result = await loadPriorAwolCounts(fakeClient(rows), ['emp-a', 'emp-a', 'emp-a'])
    expect(result.get('emp-a')).toBe(1)
  })
})

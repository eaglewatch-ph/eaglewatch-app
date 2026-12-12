import { describe, it, expect } from 'vitest'
import { csvCorrectionRequestsWaiting, csvFixesApplied, csvInputsSinceSubmit, csvLastRefusedSubmit, SA_PAYROLL_CSV_COLUMNS } from '@/app/dashboard/reports/admin/sa-payroll/queue-config'

const base = { queue_status: 'pending', submitted_at: '2026-05-16T00:00:00Z' } as never
const draft = { queue_status: 'draft', submitted_at: null }

describe('queue CSV', () => {
  it('has both new columns, in order after "Open duties"', () => {
    const labels = SA_PAYROLL_CSV_COLUMNS.map((c) => c.label)
    expect(labels.indexOf('Inputs since submit')).toBe(labels.indexOf('Open duties') + 1)
    expect(labels.indexOf('Last refused Submit')).toBe(labels.indexOf('Open duties') + 2)
  })
  it('inputs since submit', () => {
    expect(csvInputsSinceSubmit({ ...(base as object), verification: null } as never)).toBe('unchanged')
    expect(csvInputsSinceSubmit({ ...(base as object), verification: { kind: 'changed', storedHours: 86.5, currentHours: 91 } } as never)).toBe('changed (86.5h → 91.0h)')
    expect(csvInputsSinceSubmit({ ...(base as object), verification: { kind: 'legacy' } } as never)).toBe('not verified')
    expect(csvInputsSinceSubmit({ queue_status: 'draft', submitted_at: null, verification: null } as never)).toBe('')
  })
  it('an unavailable verdict on a pending row is "not verified", never blank or "unchanged"', () => {
    expect(csvInputsSinceSubmit({ ...(base as object), verification: { kind: 'unavailable' } } as never)).toBe('not verified')
  })
  it('last refused submit (PHT)', () => {
    expect(csvLastRefusedSubmit({ refusedSubmit: null } as never)).toBe('')
    expect(csvLastRefusedSubmit({ refusedSubmit: { at: '2026-05-16T02:00:00Z', openDutyCount: 2, href: 'x' } } as never)).toBe('May 16, 2026, 10:00 AM (2 open)')
  })
  it('a UTC evening instant crosses midnight into the NEXT PHT day (date AND time asserted)', () => {
    // 17:30Z on the 16th is 01:30 on the 17th in Manila (UTC+8).
    expect(csvLastRefusedSubmit({ refusedSubmit: { at: '2026-05-16T17:30:00Z', openDutyCount: 3, href: 'x' } } as never)).toBe('May 17, 2026, 1:30 AM (3 open)')
    // 16:00Z is exactly PHT midnight: the new day, 12:00 AM.
    expect(csvLastRefusedSubmit({ refusedSubmit: { at: '2026-05-16T16:00:00Z', openDutyCount: null, href: 'x' } } as never)).toBe('May 17, 2026, 12:00 AM')
  })
  it('a refusal with no open-duty count omits the count', () => {
    expect(csvLastRefusedSubmit({ refusedSubmit: { at: '2026-05-16T02:00:00Z', openDutyCount: null, href: 'x' } } as never)).toBe('May 16, 2026, 10:00 AM')
  })
  it('a draft whose Submit history was unreadable says "Refusals unknown", never blank', () => {
    expect(csvLastRefusedSubmit({ ...draft, refusedSubmit: null, refusalsUnavailable: true } as never)).toBe('Refusals unknown')
  })
  it('a draft with a readable history and no refusal is blank; a known refusal wins over the unknown flag', () => {
    expect(csvLastRefusedSubmit({ ...draft, refusedSubmit: null, refusalsUnavailable: false } as never)).toBe('')
    expect(csvLastRefusedSubmit({ ...draft, refusalsUnavailable: true, refusedSubmit: { at: '2026-05-16T02:00:00Z', openDutyCount: 1, href: 'x' } } as never)).toBe('May 16, 2026, 10:00 AM (1 open)')
  })
  it('a submitted row never says "Refusals unknown" (the pill only applies to drafts)', () => {
    expect(csvLastRefusedSubmit({ ...(base as object), refusedSubmit: null, refusalsUnavailable: true } as never)).toBe('')
  })
  it('the new columns render through the real column defs for a row', () => {
    const cell = (label: string, row: never) => {
      const field = SA_PAYROLL_CSV_COLUMNS.find((c) => c.label === label)!.field
      return typeof field === 'function' ? field(row) : row[field]
    }
    const r = { ...draft, refusedSubmit: null, refusalsUnavailable: true, provisional: null } as never
    expect(cell('Inputs since submit', r)).toBe('')
    expect(cell('Last refused Submit', r)).toBe('Refusals unknown')
  })

  it("On duty now since: its own column; the Open duties column never counts it", () => {
    const cell = (label: string, row: never) => {
      const field = SA_PAYROLL_CSV_COLUMNS.find((c) => c.label === label)!.field
      return typeof field === "function" ? field(row) : row[field]
    }
    const r = { ...draft, provisional: { mcdo: 0, operation: 0, admin: 0, total: 0, openDuties: 0, onDutyNowAt: "2026-05-19T23:02:00Z" } } as never
    expect(cell("Open duties", r)).toBe(0)
    expect(cell("On duty now since", r)).toBe("May 20, 2026, 7:02 AM")
    expect(cell("On duty now since", { ...draft, provisional: null } as never)).toBe("")
  })

  it('Correction requests waiting: the count, 0 when known-none, "unknown" when the read failed (never a silent 0)', () => {
    const labels = SA_PAYROLL_CSV_COLUMNS.map((c) => c.label)
    expect(labels).toContain('Correction requests waiting')
    expect(csvCorrectionRequestsWaiting({ pendingCorrections: { count: 3, href: 'x' } } as never)).toBe('3')
    expect(csvCorrectionRequestsWaiting({ pendingCorrections: null, pendingUnavailable: false } as never)).toBe('0')
    expect(csvCorrectionRequestsWaiting({ pendingCorrections: null, pendingUnavailable: true } as never)).toBe('unknown')
    const field = SA_PAYROLL_CSV_COLUMNS.find((c) => c.label === 'Correction requests waiting')!.field
    expect(typeof field === 'function' ? field({ pendingCorrections: { count: 2, href: 'x' } } as never) : '').toBe('2')
  })

  it('Fixes applied: the count; 0 when known-none; "unknown" when the read failed (never a silent 0); the column sits after Correction requests waiting', () => {
    const labels = SA_PAYROLL_CSV_COLUMNS.map((c) => c.label)
    expect(labels).toContain('Fixes applied')
    expect(labels.indexOf('Fixes applied')).toBe(labels.indexOf('Correction requests waiting') + 1)
    expect(csvFixesApplied({ fixesApplied: 3, fixesUnavailable: false } as never)).toBe('3')
    expect(csvFixesApplied({ fixesApplied: 0, fixesUnavailable: false } as never)).toBe('0')
    expect(csvFixesApplied({ fixesApplied: 0, fixesUnavailable: true } as never)).toBe('unknown')
    expect(csvFixesApplied({} as never)).toBe('unknown')   // a row that never went through the annotations
    const field = SA_PAYROLL_CSV_COLUMNS.find((c) => c.label === 'Fixes applied')!.field
    expect((field as (r: never) => string)({ fixesApplied: 2, fixesUnavailable: false } as never)).toBe('2')
  })
  it('"Submitted early" is a Yes/No column right after "Submitted at"', () => {
    const labels = SA_PAYROLL_CSV_COLUMNS.map((c) => c.label)
    expect(labels.indexOf('Submitted early')).toBe(labels.indexOf('Submitted at') + 1)
    const field = SA_PAYROLL_CSV_COLUMNS.find((c) => c.label === 'Submitted early')!.field as (r: never) => string
    expect(field({ submitted_at: '2026-11-14T15:59:59Z', period_end: '2026-11-15' } as never)).toBe('Yes')
    expect(field({ submitted_at: '2026-11-14T16:00:00Z', period_end: '2026-11-15' } as never)).toBe('No')
    expect(field({ submitted_at: null, period_end: '2026-11-15' } as never)).toBe('No')
  })
})

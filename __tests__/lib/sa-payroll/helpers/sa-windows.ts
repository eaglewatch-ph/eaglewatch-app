// Shared fixtures (a helper, NOT a test file: importing a *.test file would re-run its suite).
import type { SaPeriod } from '@/lib/sa-payroll/periods'

/** Real SA windows, newest first. k=0 is the CURRENT period at TODAY; k=1 is the newest FINISHED one (the 1st elapsed), k=13 the 13th elapsed. */
export const TODAY = '2026-08-20'
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
export function saWindows(count: number): SaPeriod[] {
  return Array.from({ length: count }, (_, k) => {
    const d = new Date(Date.UTC(2026, 7 - Math.floor(k / 2), 1))      // Aug 2026 minus floor(k/2) months
    const y = d.getUTCFullYear(), m = d.getUTCMonth()
    const mm = String(m + 1).padStart(2, '0')
    const second = k % 2 === 0
    const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
    return { id: `p-${k}`, period_code: `c${k}`, start_date: `${y}-${mm}-${second ? '16' : '01'}`, end_date: `${y}-${mm}-${second ? String(lastDay) : '15'}` }
  })
}
/** every window twice: batch 2 (canonical, id uuid(k)) and batch 1 (the NONCANONICAL twin, id uuid(100 + k)) */
export const twinRows = (count: number) => saWindows(count).flatMap((p, k) => [
  { id: uuid(k), period_code: p.period_code, start_date: p.start_date, end_date: p.end_date, dmc_submission_date: null, payroll_batches: { batch_number: 2 } },
  { id: uuid(100 + k), period_code: p.period_code, start_date: p.start_date, end_date: p.end_date, dmc_submission_date: null, payroll_batches: { batch_number: 1 } },
])

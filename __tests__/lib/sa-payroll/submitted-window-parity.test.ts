// Parity of the TS findSubmittedWindow with the SQL helper sa_manila_period_settled (migration 20261020100001).
// The SQL side runs the SAME golden cases in scripts/sql-arms/20261020100001-sa-soundoff-guards.mjs.
import { describe, it, expect } from 'vitest'
import golden from '../../../scripts/sql-arms/fixtures/20261020-sa-soundoff-settled-parity.json'
import { findSubmittedWindow, type SubmittedWindow } from '@/lib/sa-payroll/submitted-window'

type Dmc = { sa: string; period: string; submittedAt: string | null; reviewStatus: string }

// The settled predicate of loadSubmittedWindows' query (.or('submitted_at.not.is.null,review_status.neq.pending')).
const settled = (d: Dmc) => d.submittedAt !== null || d.reviewStatus !== 'pending'

const windows: SubmittedWindow[] = (golden.dmcs as Dmc[]).filter(settled).map((d) => {
  const p = golden.periods.find((x) => x.id === d.period)!
  return { saId: d.sa, periodCode: p.code, startDate: p.start, endDate: p.end }
})

describe('findSubmittedWindow vs sa_manila_period_settled golden cases', () => {
  for (const c of golden.cases) {
    it(c.name, () => {
      const w = findSubmittedWindow({ sa_id: c.sa, submitted_at: c.at }, windows)
      expect(w === null ? null : (w.periodCode ?? w.startDate)).toBe(c.expect)
    })
  }
})

import { describe, it, expect } from 'vitest'
import { latestReportForStage } from './stage-report'

type R = { id: string; guard_id: string; movement_type: string }

describe('latestReportForStage', () => {
  it('picks the report of the guard\'s CURRENT stage, not a newer one for another stage', () => {
    // newest first: a newer pending for_interview report, then an older pending for_ojt one
    const reports: R[] = [
      { id: 'r-int', guard_id: 'g1', movement_type: 'for_interview' },
      { id: 'r-ojt', guard_id: 'g1', movement_type: 'for_ojt' },
    ]
    const out = latestReportForStage(reports, new Map([['g1', 'for_ojt']]))
    expect(out.get('g1')?.id).toBe('r-ojt')
  })

  it('leaves a guard whose only report is for another stage out of the result', () => {
    const out = latestReportForStage([{ id: 'r1', guard_id: 'g1', movement_type: 'for_interview' }], new Map([['g1', 'for_ojt']]))
    expect(out.has('g1')).toBe(false)
  })

  it('keeps the first (newest) report when a guard has two for the same stage', () => {
    const reports: R[] = [
      { id: 'new', guard_id: 'g1', movement_type: 'new_guard' },
      { id: 'old', guard_id: 'g1', movement_type: 'new_guard' },
    ]
    expect(latestReportForStage(reports, new Map([['g1', 'new_guard']])).get('g1')?.id).toBe('new')
  })
})

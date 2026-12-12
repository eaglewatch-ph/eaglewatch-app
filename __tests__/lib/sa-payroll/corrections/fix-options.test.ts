import { describe, it, expect } from 'vitest'
import { fixOptionsFor } from '@/lib/sa-payroll/corrections/fix-options'

const kinds = (o: { kind: 'unpaired_start' | 'orphan_end'; onDutyNow: boolean }) => fixOptionsFor(o).options.map((x) => x.kind)

describe('fixOptionsFor (the spec table)', () => {
  it('Start with no End -> add_end, correct_time, mark_day_off, trash (in that order)', () => {
    expect(kinds({ kind: 'unpaired_start', onDutyNow: false })).toEqual(['add_end', 'correct_time', 'mark_day_off', 'trash'])
  })
  it('End with no Start -> add_start, correct_time, trash', () => {
    expect(kinds({ kind: 'orphan_end', onDutyNow: false })).toEqual(['add_start', 'correct_time', 'trash'])
  })
  it('on duty now: add_end is absent, the rest stay', () => {
    expect(kinds({ kind: 'unpaired_start', onDutyNow: true })).toEqual(['correct_time', 'mark_day_off', 'trash'])
  })
  it('the flag changes nothing for an orphan End', () => {
    expect(kinds({ kind: 'orphan_end', onDutyNow: true })).toEqual(['add_start', 'correct_time', 'trash'])
  })
  it('labels are quoted from the spec', () => {
    const s = fixOptionsFor({ kind: 'unpaired_start', onDutyNow: false }).options
    expect(s.map((o) => o.label)).toEqual(['Add End', 'Correct Start time', 'Mark as day off', 'Trash (duplicate / mistake)'])
    expect(s[0].prompt).toBe('I forgot my End, it was at __')
    const e = fixOptionsFor({ kind: 'orphan_end', onDutyNow: false }).options
    expect(e.map((o) => o.label)).toEqual(['Add Start', 'Correct End time', 'Trash (duplicate / mistake)'])
    expect(e[0].prompt).toBe('I forgot my Start, it was at __')
  })
  it('needsTime is true exactly for the time kinds', () => {
    for (const o of [...fixOptionsFor({ kind: 'unpaired_start', onDutyNow: false }).options, ...fixOptionsFor({ kind: 'orphan_end', onDutyNow: false }).options]) {
      expect(o.needsTime).toBe(['add_end', 'add_start', 'correct_time'].includes(o.kind))
    }
  })
})

import { describe, expect, it } from 'vitest'
import { buildShiftChangesCsv, SHIFT_CSV_CAP_NOTE } from './shift-change-csv'
import { FORMER_REVIEWER_NAME, type ShiftChangeRow } from './shift-change-feed'

const row = (over: Partial<ShiftChangeRow> = {}): ShiftChangeRow => ({
  id: 'a1', changedAt: '2026-10-05T02:00:00Z', detachmentId: 'd1', detachmentName: 'Alpha Store', detachmentFound: true,
  detachmentCode: 'C-1', clientName: 'Client A', changer: { name: 'Santos, Sally', kind: 'sa' },
  changes: [
    { field: 'duty_ds_start', label: 'Day shift start', from: '06:00', to: '07:00' },
    { field: 'duty_ds_end', label: 'Day shift end', from: '18:00', to: '19:00' },
  ],
  reviewable: true, review: null, newTimes: {}, ...over,
})

describe('buildShiftChangesCsv', () => {
  it('has the agreed columns and one line per changed field', () => {
    const lines = buildShiftChangesCsv([row()], false).split('\r\n')
    expect(lines[0]).toBe('When (PHT),Detachment,Detachment ID,Client,Changed by,Changer type,Shift field,From,To,Reviewed by,Reviewed at')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toContain('Alpha Store,C-1,Client A,"Santos, Sally",SA,Day shift start,06:00,07:00')
  })
  it('fills Reviewed by / at for a reviewed row and leaves them empty otherwise', () => {
    const reviewed = row({ review: { reviewedAt: '2026-10-06T01:00:00+00:00', reviewedBy: 'u1', reviewerName: 'Adam Admin' } })
    const lines = buildShiftChangesCsv([reviewed, row()], false).split('\r\n')
    expect(lines[1]).toContain('Adam Admin')
    expect(lines[3].endsWith(',,')).toBe(true)
  })
  it('a review whose reviewer account is gone reads "a former user"', () => {
    const gone = row({ review: { reviewedAt: '2026-10-06T01:00:00+00:00', reviewedBy: null, reviewerName: FORMER_REVIEWER_NAME } })
    expect(buildShiftChangesCsv([gone], false).split('\r\n')[1]).toContain(`,${FORMER_REVIEWER_NAME},`)
  })
  it('neutralises formula injection through the shared escaper', () => {
    const csv = buildShiftChangesCsv([row({ detachmentName: '=HYPERLINK("x")' })], false)
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`)
  })
  it('appends a note row when the scan was capped', () => {
    const lines = buildShiftChangesCsv([row()], true).split('\r\n')
    expect(lines[lines.length - 1]).toContain(SHIFT_CSV_CAP_NOTE)
  })
  it('has no note row when the scan was not capped', () => {
    expect(buildShiftChangesCsv([row()], false)).not.toContain(SHIFT_CSV_CAP_NOTE)
  })
})

import { describe, it, expect } from 'vitest'
import {
  paperTrailNudgeFingerprint,
  decidePaperTrailNudge,
  buildPaperTrailNudgeMessage,
  missingPaperTrailFields,
  type NudgeRow,
} from '../paper-trail-nudge'

const rows: NudgeRow[] = [
  { entryId: 'a', detachmentName: 'Store A', missing: ['reported by'] },
  { entryId: 'b', detachmentName: 'Store B', missing: ['received by', 'accounting acknowledged'] },
]

describe('paperTrailNudgeFingerprint', () => {
  it('is stable regardless of row order', () => {
    expect(paperTrailNudgeFingerprint(rows)).toBe(paperTrailNudgeFingerprint([rows[1], rows[0]]))
  })
})

describe('decidePaperTrailNudge', () => {
  it('fires when non-empty and the fingerprint changed', () => {
    const d = decidePaperTrailNudge(rows, 'stale-fp')
    expect(d.fire).toBe(true)
    expect(d.count).toBe(2)
  })
  it('does not fire when the fingerprint is unchanged', () => {
    const fp = paperTrailNudgeFingerprint(rows)
    expect(decidePaperTrailNudge(rows, fp).fire).toBe(false)
  })
  it('does not fire on an empty set', () => {
    expect(decidePaperTrailNudge([], '').fire).toBe(false)
  })
})

describe('buildPaperTrailNudgeMessage', () => {
  it('summarizes count + lists sites', () => {
    const { title, body } = buildPaperTrailNudgeMessage(rows)
    expect(title).toBe('2 IDOF entries missing paper trail')
    expect(body).toContain('Store A')
    expect(body).toContain('Store B')
  })
})

describe('missingPaperTrailFields', () => {
  const complete = {
    reported_by: 'Cpl Dela Cruz',
    reported_by_employee_id: null,
    received_by: 'Accounting',
    accounting_confirmed_at: '2026-07-07',
  }
  it('returns [] when all three elements are present', () => {
    expect(missingPaperTrailFields(complete)).toEqual([])
  })
  it('accepts reported_by_employee_id as a reporter', () => {
    expect(
      missingPaperTrailFields({ ...complete, reported_by: null, reported_by_employee_id: 'emp-1' }),
    ).toEqual([])
  })
  it('lists every missing element', () => {
    expect(
      missingPaperTrailFields({
        reported_by: null,
        reported_by_employee_id: null,
        received_by: null,
        accounting_confirmed_at: null,
      }),
    ).toEqual(['reported by', 'received by', 'accounting acknowledged'])
  })
})

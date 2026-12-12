import { describe, expect, it } from 'vitest'
import { newerPendingForRecord } from '../newer-pending-report'

const flagged = { review_status: 'flagged', created_at: '2026-12-01T08:00:00Z' }
const waitingReport = (created_at: string) => ({ id: 'p1', review_status: 'pending', movement_type: 'new_guard', created_at })

describe('newerPendingForRecord', () => {
  // Catches: a guard whose shown record is an older FLAGGED report losing the link to the newer report that is waiting for review
  // (the lookup used to skip every guard that already had a record).
  it('a pending report filed after the flagged record is attached to the row', () => {
    expect(newerPendingForRecord(flagged, waitingReport('2026-12-03T08:00:00Z'))?.id).toBe('p1')
  })

  // Catches: an OLDER pending report (filed before the flagged one) being offered as "waiting" on a row whose record already moved on.
  it('a pending report older than the flagged record, or filed at the same moment, is not attached', () => {
    expect(newerPendingForRecord(flagged, waitingReport('2026-11-30T08:00:00Z'))).toBeNull()
    expect(newerPendingForRecord(flagged, waitingReport('2026-12-01T08:00:00Z'))).toBeNull()
  })

  // Catches: an acknowledged record suddenly growing a "waiting" link beside its normal actions (only the flagged case is meant to change).
  it('an acknowledged record never carries a pending report', () => {
    expect(newerPendingForRecord({ ...flagged, review_status: 'acknowledged' }, waitingReport('2026-12-03T08:00:00Z'))).toBeNull()
  })

  it('nothing to attach when either side is missing or its time cannot be read', () => {
    expect(newerPendingForRecord(undefined, waitingReport('2026-12-03T08:00:00Z'))).toBeNull()
    expect(newerPendingForRecord(flagged, undefined)).toBeNull()
    expect(newerPendingForRecord(flagged, waitingReport('not a date'))).toBeNull()
  })
})

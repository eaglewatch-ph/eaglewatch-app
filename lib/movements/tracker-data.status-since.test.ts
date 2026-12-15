import { describe, it, expect } from 'vitest'
import { statusSinceFromAudit, statusSinceOrCreated } from './tracker-data'

describe('statusSinceFromAudit', () => {
  it('shifts the UTC timestamp to the Manila calendar day before cutting the date', () => {
    // 16:30 UTC on Nov 19 is 00:30 on Nov 20 in Manila.
    const out = statusSinceFromAudit(
      [{ employee_id: 'g1', new_status: 'for_ojt', changed_at: '2026-11-19T16:30:00Z' }],
      new Map([['g1', 'for_ojt']]),
    )
    expect(out.get('g1')).toBe('2026-11-20')
  })

  it('takes the latest change INTO the current status (rows arrive newest first) and ignores other statuses', () => {
    const out = statusSinceFromAudit(
      [
        { employee_id: 'g1', new_status: 'for_interview', changed_at: '2026-11-25T01:00:00Z' },
        { employee_id: 'g1', new_status: 'for_ojt', changed_at: '2026-11-22T01:00:00Z' },
        { employee_id: 'g1', new_status: 'for_ojt', changed_at: '2026-11-10T01:00:00Z' },
      ],
      new Map([['g1', 'for_ojt']]),
    )
    expect(out.get('g1')).toBe('2026-11-22')
  })
})

describe('statusSinceOrCreated', () => {
  it('uses the PHT creation day for a guard added directly into the stage (no audit row)', () => {
    // 17:00 UTC on Nov 19 is already Nov 20 in Manila.
    expect(statusSinceOrCreated(undefined, '2026-11-19T17:00:00Z')).toBe('2026-11-20')
  })

  it('keeps null for a record created before the audit table existed', () => {
    expect(statusSinceOrCreated(undefined, '2026-04-27T10:00:00Z')).toBeNull()
    expect(statusSinceOrCreated(undefined, null)).toBeNull()
  })

  it('starts counting at the first PHT day of the audit table', () => {
    // 2026-04-27 17:00 UTC = 2026-04-28 01:00 PHT.
    expect(statusSinceOrCreated(undefined, '2026-04-27T17:00:00Z')).toBe('2026-04-28')
  })

  it('lets a real audit date win over the creation day', () => {
    expect(statusSinceOrCreated('2026-11-22', '2026-11-01T01:00:00Z')).toBe('2026-11-22')
  })
})

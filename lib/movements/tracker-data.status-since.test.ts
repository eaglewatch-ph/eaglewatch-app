import { describe, it, expect } from 'vitest'
import { statusSinceFromAudit } from './tracker-data'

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

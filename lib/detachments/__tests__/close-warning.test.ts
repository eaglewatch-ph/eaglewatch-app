import { describe, it, expect } from 'vitest'
import { closeStoreWarningLines } from '../close-warning'

const none = { assigned: 0, incoming: 0, onDutyNow: 0, dutyAfter: 0, latestDutyAfter: null }

describe('closeStoreWarningLines', () => {
  // Fails if a quiet store shows an empty or "0 guards" warning.
  it('says nothing when nothing applies', () => {
    expect(closeStoreWarningLines(none, '2026-10-05', 1)).toEqual([])
  })

  // Fails if a count is dropped, or the admin is not told that duty after the chosen day disappears from the DMC.
  it('names each thing still happening, with the latest duty date and a later-date suggestion', () => {
    expect(closeStoreWarningLines({ assigned: 2, incoming: 0, onDutyNow: 1, dutyAfter: 3, latestDutyAfter: '2026-10-09' }, '2026-10-05', 1)).toEqual([
      '2 guards are still assigned to this store.',
      '1 guard is on duty at this store right now.',
      '3 duty records are dated after Oct 5, 2026 (latest Oct 9, 2026). Those days are after the last day, so the DMC will not show them; consider a later termination date.',
    ])
  })

  // Fails if guards still waiting to start at the store are dropped from the warning.
  it('gives guards who have not started yet their own line, right after the assigned one', () => {
    expect(closeStoreWarningLines({ ...none, assigned: 2, incoming: 1, onDutyNow: 1 }, '2026-10-05', 1)).toEqual([
      '2 guards are still assigned to this store.',
      "1 guard has an assignment order to this store but hasn't started yet.",
      '1 guard is on duty at this store right now.',
    ])
    expect(closeStoreWarningLines({ ...none, incoming: 2 }, '2026-10-05', 4)).toEqual([
      "2 guards have an assignment order to these stores but haven't started yet.",
    ])
  })

  it('speaks of several stores as several', () => {
    expect(closeStoreWarningLines({ ...none, assigned: 1 }, '2026-10-05', 4)).toEqual(['1 guard is still assigned to these stores.'])
  })
})

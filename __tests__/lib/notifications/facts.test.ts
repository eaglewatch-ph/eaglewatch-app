// __tests__/lib/notifications/facts.test.ts
import { describe, it, expect } from 'vitest'
import { factsToPayload } from '@/lib/notifications/facts'

describe('factsToPayload', () => {
  it('drops undefined fields and keeps present ones', () => {
    const p = factsToPayload({
      detachmentName: 'Planet Sports', detachmentId: 'd1',
      supervisorName: 'Sgt. R. Mendoza',
      coverage: { onDayOff: 6, dayOffAllowed: 4, unmannedPosts: 1, mdbddoRequired: 18, mdbddoPresent: 16 },
    })
    expect(p.facts.detachmentName).toBe('Planet Sports')
    expect(p.facts.coverage?.onDayOff).toBe(6)
    expect('guardName' in p.facts).toBe(false)
  })

  it('drops undefined nested coverage fields and omits coverage entirely when empty', () => {
    const p = factsToPayload({
      detachmentName: 'X',
      coverage: { onDayOff: undefined, unmannedPosts: 2 },
    })
    expect(p.facts.coverage).toEqual({ unmannedPosts: 2 })
    const p2 = factsToPayload({ detachmentName: 'X', coverage: { onDayOff: undefined } })
    expect('coverage' in p2.facts).toBe(false)
  })

  it('keeps falsy-but-defined values like 0 and empty string', () => {
    const p = factsToPayload({ lengthDays: 0, coverage: { unmannedPosts: 0 } })
    expect(p.facts.lengthDays).toBe(0)
    expect(p.facts.coverage?.unmannedPosts).toBe(0)
  })
})

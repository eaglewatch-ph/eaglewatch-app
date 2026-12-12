import { describe, it, expect } from 'vitest'
import { isStalled } from '../stalled-discipline'

describe('isStalled', () => {
  it('true when no action and filed > 2 days ago', () => { expect(isStalled('2026-05-26T00:00:00Z', null, '2026-05-30')).toBe(true) })
  it('false when action already taken', () => { expect(isStalled('2026-05-26T00:00:00Z', 'suspension', '2026-05-30')).toBe(false) })
  it('false when filed within 2 days', () => { expect(isStalled('2026-05-29T00:00:00Z', null, '2026-05-30')).toBe(false) })
})

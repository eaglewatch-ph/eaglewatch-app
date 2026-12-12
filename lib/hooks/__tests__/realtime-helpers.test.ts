// lib/hooks/__tests__/realtime-helpers.test.ts
import { describe, it, expect } from 'vitest'
import { createSeqGenerator } from '@/lib/hooks/realtime-helpers'

describe('createSeqGenerator', () => {
  it('returns monotonically increasing integers starting at 1', () => {
    const next = createSeqGenerator()
    expect(next()).toBe(1)
    expect(next()).toBe(2)
    expect(next()).toBe(3)
  })

  it('independent generators do not share counters', () => {
    const a = createSeqGenerator()
    const b = createSeqGenerator()
    expect(a()).toBe(1)
    expect(b()).toBe(1)
    expect(a()).toBe(2)
  })
})

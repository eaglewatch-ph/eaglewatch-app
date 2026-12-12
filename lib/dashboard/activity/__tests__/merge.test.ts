import { describe, it, expect } from 'vitest'
import { mergeActivity } from '../merge'
import type { ActivityEvent } from '../types'

const ev = (id: string, occurredAt: string): ActivityEvent => ({
  id, type: 'movement_filed', occurredAt, actorName: '', title: id, href: '#', classification: 'deployment',
})

describe('mergeActivity', () => {
  it('sorts newest-first across sources, dedups by id, caps at limit', () => {
    const out = mergeActivity([[ev('a','2026-05-30T01:00:00Z')],[ev('b','2026-05-30T03:00:00Z'), ev('a','2026-05-30T01:00:00Z')]], 10)
    expect(out.map((e) => e.id)).toEqual(['b','a'])
  })
  it('respects the limit', () => {
    const rows = Array.from({ length: 5 }, (_, i) => ev(`e${i}`, `2026-05-30T0${i}:00:00Z`))
    expect(mergeActivity([rows], 3)).toHaveLength(3)
  })
  it('filters out before-cursor when cursor provided', () => {
    const out = mergeActivity([[ev('b','2026-05-30T03:00:00Z'), ev('a','2026-05-30T01:00:00Z')]], 10, '2026-05-30T02:00:00Z')
    expect(out.map((e) => e.id)).toEqual(['a'])
  })
})

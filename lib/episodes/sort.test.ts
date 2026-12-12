import { describe, it, expect } from 'vitest'
import { sortEpisodesForTimeline } from './sort'
import type { EpisodeWithContext } from './types'

function ep(o: Partial<EpisodeWithContext>): EpisodeWithContext {
  return {
    id: 'x', employee_id: 'e1', guard_code: null,
    start_date: null, end_date: null, exit_reason: null,
    detachment_id: null, position: null, source: 'manual',
    notes: null, created_at: '2026-01-01', created_by: null,
    detachment_name: null, episode_for_name: '',
    ...o,
  }
}

describe('sortEpisodesForTimeline', () => {
  it('puts open episode first', () => {
    const closed = ep({ id: 'closed', exit_reason: 'resigned', end_date: '2024-01-01' })
    const open   = ep({ id: 'open',   exit_reason: null,        start_date: '2023-01-01' })
    expect(sortEpisodesForTimeline([closed, open])[0].id).toBe('open')
  })

  it('orders closed episodes by start_date descending', () => {
    const a = ep({ id: 'a', exit_reason: 'resigned', start_date: '2020-01-01' })
    const b = ep({ id: 'b', exit_reason: 'resigned', start_date: '2023-01-01' })
    const out = sortEpisodesForTimeline([a, b])
    expect(out.map(e => e.id)).toEqual(['b', 'a'])
  })

  it('places legacy episodes (NULL start_date) last', () => {
    const dated  = ep({ id: 'dated',  exit_reason: 'resigned',      start_date: '2020-01-01' })
    const legacy = ep({ id: 'legacy', exit_reason: 'unknown_legacy', start_date: null })
    const out = sortEpisodesForTimeline([legacy, dated])
    expect(out.map(e => e.id)).toEqual(['dated', 'legacy'])
  })
})

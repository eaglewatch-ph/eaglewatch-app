import { describe, it, expect } from 'vitest'
import { compareClosedEpisodesDesc, pickLastClosedDetachment } from '../effective-detachment'

const ep = (o: Partial<{ end_date: string | null; start_date: string | null; created_at: string; exit_reason: string | null; detachment_id: string | null }>) => ({
  end_date: null, start_date: null, created_at: '2026-01-01T00:00:00Z',
  exit_reason: 'resigned', detachment_id: 'det-1', ...o,
})

describe('compareClosedEpisodesDesc — pinned ordering (end_date DESC NULLS LAST, start_date DESC NULLS LAST, created_at DESC)', () => {
  it('later end_date sorts first', () => {
    expect(compareClosedEpisodesDesc(ep({ end_date: '2026-05-01' }), ep({ end_date: '2026-04-01' }))).toBeLessThan(0)
  })
  it('null end_date sorts last', () => {
    expect(compareClosedEpisodesDesc(ep({ end_date: null }), ep({ end_date: '2020-01-01' }))).toBeGreaterThan(0)
  })
  it('ties on end_date break by start_date desc, nulls last', () => {
    const a = ep({ end_date: '2026-05-01', start_date: '2026-01-01' })
    const b = ep({ end_date: '2026-05-01', start_date: null })
    expect(compareClosedEpisodesDesc(a, b)).toBeLessThan(0)
  })
  it('ties on both dates break by created_at desc', () => {
    const a = ep({ created_at: '2026-06-01T00:00:00Z' })
    const b = ep({ created_at: '2026-05-01T00:00:00Z' })
    expect(compareClosedEpisodesDesc(a, b)).toBeLessThan(0)
  })
})

describe('pickLastClosedDetachment', () => {
  it('ignores open episodes and closed episodes without a detachment', () => {
    const eps = [
      ep({ exit_reason: null, detachment_id: 'det-open', end_date: '2026-12-31' }),
      ep({ detachment_id: null, end_date: '2026-12-30' }),
      ep({ detachment_id: 'det-real', end_date: '2026-01-15' }),
    ]
    expect(pickLastClosedDetachment(eps)?.detachment_id).toBe('det-real')
  })
  it('returns null when nothing qualifies', () => {
    expect(pickLastClosedDetachment([ep({ exit_reason: null })])).toBeNull()
    expect(pickLastClosedDetachment([])).toBeNull()
  })
  it('does not mutate the input array', () => {
    const eps = [ep({ end_date: '2026-01-01' }), ep({ end_date: '2026-02-01' })]
    const copy = [...eps]
    pickLastClosedDetachment(eps)
    expect(eps).toEqual(copy)
  })
})

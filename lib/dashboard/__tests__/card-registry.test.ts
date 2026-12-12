import { describe, it, expect } from 'vitest'
import { DASHBOARD_CARDS } from '../card-registry'
import { EXITS_WATCH_LEVEL } from '@/lib/deployment-stats/thresholds'

describe('DASHBOARD_CARDS — ddo-automation', () => {
  it('registers the ddo-automation card under the materials section', () => {
    const card = DASHBOARD_CARDS.find((c) => c.key === 'ddo-automation')
    expect(card).toBeDefined()
    expect(card?.sections).toContain('materials')
    expect(card?.classifications).toContain('materials')
  })
})

describe('DASHBOARD_CARDS — mcdo-shift-mix', () => {
  it('registers the mcdo-shift-mix card under the sa section', () => {
    const card = DASHBOARD_CARDS.find((c) => c.key === 'mcdo-shift-mix')
    expect(card).toBeDefined()
    expect(card?.sections).toContain('sa')
    expect(card?.classifications).toContain('sa')
  })
})

describe('DASHBOARD_CARDS — ps-shift-mix', () => {
  it('registers the ps-shift-mix card under the sa section', () => {
    const card = DASHBOARD_CARDS.find((c) => c.key === 'ps-shift-mix')
    expect(card).toBeDefined()
    expect(card?.sections).toContain('sa')
    expect(card?.classifications).toContain('sa')
    expect(card?.severity).toEqual({ warnAt: 1, dangerAt: 3 })
  })
})

describe('DASHBOARD_CARDS — deployment-stats', () => {
  it('registers the deployment-stats card under the deployment section', () => {
    const card = DASHBOARD_CARDS.find((c) => c.key === 'deployment-stats')
    expect(card).toBeDefined()
    expect(card?.sections).toEqual(['deployment'])
    expect(card?.classifications).toEqual([])
    expect(card?.severity).toEqual({ warnAt: 3, dangerAt: 6 })
    expect(card?.staleAfterMs).toBe(300_000)
    // warnAt must agree with the chart's own "watch level" reference line.
    expect(card?.severity.warnAt).toBe(EXITS_WATCH_LEVEL.value)
  })
})

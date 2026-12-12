import { describe, it, expect } from 'vitest'
import { summarizeBulkNudge } from '../lib/nudge-result'
import { NUDGE_OVER_CAP_REASON } from '../lib/nudge-cap'

const cut = (iasId: string) => ({ iasId, reason: NUDGE_OVER_CAP_REASON })
const cool = (iasId: string) => ({ iasId, reason: 'Already nudged in the last 12h.' })

describe('summarizeBulkNudge', () => {
  it('all sent -> success', () =>
    expect(summarizeBulkNudge({ nudged: ['a'], skipped: [] })).toEqual({ level: 'success', text: 'Nudged 1 case' }))
  it('nothing at all -> info', () =>
    expect(summarizeBulkNudge({ nudged: [], skipped: [] })).toEqual({ level: 'info', text: 'No cases were nudged' }))
  it('partial with ordinary skips -> warning with the reasons note', () =>
    expect(summarizeBulkNudge({ nudged: ['a', 'b'], skipped: [cool('c')] })).toEqual({
      level: 'warning', text: 'Nudged 2 cases — 1 skipped (not stalled / on cooldown / already actioned)',
    }))
  it('cap cuts are named "not sent", apart from ordinary skips', () =>
    expect(summarizeBulkNudge({ nudged: ['a'], skipped: [cut('b'), cool('c')] })).toEqual({
      level: 'warning',
      text: 'Nudged 1 case — 1 skipped (not stalled / on cooldown / already actioned); 1 not sent (at most 200 cases are nudged at a time)',
    }))
  it('nothing nudged but something skipped -> info, never success', () =>
    expect(summarizeBulkNudge({ nudged: [], skipped: [cut('a')] })).toEqual({
      level: 'info', text: 'No cases were nudged — 1 not sent (at most 200 cases are nudged at a time)',
    }))
})

import { describe, it, expect } from 'vitest'
import { silentDetachments, silentParticipants } from '../silent'

describe('silentDetachments', () => {
  it('returns active detachment ids with no soundoff today', () => {
    const active = ['d1', 'd2', 'd3']
    const withSoundoff = new Set(['d2'])
    expect(silentDetachments(active, withSoundoff).sort()).toEqual(['d1', 'd3'])
  })
  it('returns empty when all active detachments have soundoffs', () => {
    expect(silentDetachments(['d1'], new Set(['d1']))).toEqual([])
  })
})

describe('silentParticipants', () => {
  it('returns participant ids with no soundoff today', () => {
    const participants = ['a', 'b', 'c']
    const todaySoundoffs = new Set(['b'])
    expect(silentParticipants(participants, todaySoundoffs).sort()).toEqual(['a', 'c'])
  })
  it('returns empty when all participants sounded off today', () => {
    expect(silentParticipants(['a', 'b'], new Set(['a', 'b']))).toEqual([])
  })
  it('returns all participants when none sounded off today', () => {
    expect(silentParticipants(['a', 'b'], new Set()).sort()).toEqual(['a', 'b'])
  })
  it('returns empty when participant list is empty', () => {
    expect(silentParticipants([], new Set(['b']))).toEqual([])
  })
})

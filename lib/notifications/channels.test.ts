import { describe, it, expect } from 'vitest'
import { effectiveChannels } from './channels'

describe('effectiveChannels', () => {
  it('returns the registry channels when no restriction is given', () => {
    expect(effectiveChannels(['in_app', 'email'])).toEqual(['in_app', 'email'])
  })
  it('intersects (subtractive) with the restriction — never adds a channel', () => {
    expect(effectiveChannels(['in_app', 'email'], ['in_app'])).toEqual(['in_app'])
    expect(effectiveChannels(['in_app'], ['email'])).toEqual([])
    expect(effectiveChannels(['in_app'], ['in_app', 'email'])).toEqual(['in_app'])
  })
})

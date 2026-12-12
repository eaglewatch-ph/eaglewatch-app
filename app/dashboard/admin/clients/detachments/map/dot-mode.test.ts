import { describe, it, expect } from 'vitest'
import { markerDotMode, DOT_MAX_ZOOM } from './dot-mode'

describe('markerDotMode', () => {
  it('renders dots below DOT_MAX_ZOOM and teardrops at/above it', () => {
    expect(markerDotMode(DOT_MAX_ZOOM - 1)).toBe(true)  // 14 → dots
    expect(markerDotMode(DOT_MAX_ZOOM)).toBe(false)     // 15 → teardrops
    expect(markerDotMode(13)).toBe(true)                // un-cluster zoom → dots
    expect(markerDotMode(18)).toBe(false)
  })
})

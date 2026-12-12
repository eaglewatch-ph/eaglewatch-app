import { describe, it, expect } from 'vitest'
import { parseLabelMode, shouldShowLabels, LABEL_MIN_ZOOM, DEFAULT_LABEL_MODE } from './label-mode'

describe('parseLabelMode', () => {
  it('accepts valid modes', () => {
    expect(parseLabelMode('auto')).toBe('auto')
    expect(parseLabelMode('on')).toBe('on')
    expect(parseLabelMode('off')).toBe('off')
  })
  it('falls back to default on garbage/null', () => {
    expect(parseLabelMode(null)).toBe(DEFAULT_LABEL_MODE)
    expect(parseLabelMode('nonsense')).toBe(DEFAULT_LABEL_MODE)
  })
})

describe('shouldShowLabels', () => {
  it('on = always, off = never', () => {
    expect(shouldShowLabels('on', 3)).toBe(true)
    expect(shouldShowLabels('off', 18)).toBe(false)
  })
  it('auto = zoom-gated at LABEL_MIN_ZOOM', () => {
    expect(shouldShowLabels('auto', LABEL_MIN_ZOOM - 1)).toBe(false)
    expect(shouldShowLabels('auto', LABEL_MIN_ZOOM)).toBe(true)
    expect(shouldShowLabels('auto', LABEL_MIN_ZOOM + 2)).toBe(true)
  })
})

// lib/experience/sparkline.test.ts
import { describe, expect, it } from 'vitest'
import { sparklinePoints, sparklineSegments } from './sparkline'

describe('sparklinePoints', () => {
  it('maps first/last values to the x extremes and min/max to the y extremes', () => {
    const pts = sparklinePoints([0, 10], 100, 24)
    // y is inverted (SVG): max value -> y 0, min -> y 24.
    expect(pts).toBe('0,24 100,0')
  })
  it('spaces N points evenly', () => {
    const pts = sparklinePoints([0, 5, 10], 100, 24)
    expect(pts).toBe('0,24 50,12 100,0')
  })
  it('renders a flat series as a midline (no divide-by-zero)', () => {
    expect(sparklinePoints([3, 3, 3], 100, 24)).toBe('0,12 50,12 100,12')
  })
  it('returns empty string for fewer than 2 points', () => {
    expect(sparklinePoints([], 100, 24)).toBe('')
    expect(sparklinePoints([5], 100, 24)).toBe('')
  })
  it('rounds to 1 decimal to keep the path compact', () => {
    expect(sparklinePoints([0, 1, 3], 90, 24)).toBe('0,24 45,16 90,0')
  })
})

describe('sparklineSegments', () => {
  it('matches sparklinePoints when nothing is null', () => {
    const { segments, dots } = sparklineSegments([0, 5, 10], 100, 24)
    expect(segments).toEqual([sparklinePoints([0, 5, 10], 100, 24)])
    expect(dots).toEqual([])
  })
  it('breaks the line at a gap instead of drawing the gap as zero', () => {
    const { segments } = sparklineSegments([0, 10, null, 0, 10], 100, 24)
    // Four steps of 25. The gap at index 2 splits the run; x positions still
    // come from the full-length index, so the months stay put.
    expect(segments).toEqual(['0,24 25,0', '75,24 100,0'])
  })
  it('scales y over the non-null values only', () => {
    const { segments } = sparklineSegments([null, 0, 10, null], 100, 24)
    expect(segments).toEqual(['33.3,24 66.7,0'])
  })
  it('emits an isolated value as a dot — a 1-point polyline draws nothing', () => {
    const { segments, dots } = sparklineSegments([null, 5, null, 1, 9], 100, 24)
    expect(segments).toEqual(['75,24 100,0'])
    expect(dots).toEqual([{ x: 25, y: 12 }])
  })
  it('renders a flat known series as a midline (no divide-by-zero)', () => {
    expect(sparklineSegments([3, 3, null], 100, 24).segments).toEqual(['0,12 50,12'])
  })
  it('emits two dots when a gap isolates both ends', () => {
    expect(sparklineSegments([3, null, 3], 100, 24)).toEqual({
      segments: [], dots: [{ x: 0, y: 12 }, { x: 100, y: 12 }],
    })
  })
  it('returns nothing to draw when every value is null or the series is too short', () => {
    expect(sparklineSegments([null, null], 100, 24)).toEqual({ segments: [], dots: [] })
    expect(sparklineSegments([], 100, 24)).toEqual({ segments: [], dots: [] })
    expect(sparklineSegments([5], 100, 24)).toEqual({ segments: [], dots: [] })
  })
})

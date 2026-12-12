import { describe, expect, it } from 'vitest'
import { decodeShareState, encodeShareState, type ShareState } from './share'

const UUID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

describe('share codec', () => {
  it('round-trips a full state', () => {
    const s: ShareState = {
      theme: 'gold',
      clientId: UUID,
      camera: { lng: 121.04823, lat: 14.55471, zoom: 11.25 },
      statuses: ['operational', 'terminated'],
      healthLayer: false,
      tour: true,
    }
    const decoded = decodeShareState('#' + encodeShareState(s))
    expect(decoded.theme).toBe('gold')
    expect(decoded.clientId).toBe(UUID)
    expect(decoded.camera).toEqual({ lng: 121.04823, lat: 14.55471, zoom: 11.25 })
    expect(decoded.statuses).toEqual(['operational', 'terminated'])
    expect(decoded.healthLayer).toBe(false)
    expect(decoded.tour).toBe(true)
  })

  it('omits defaults and empty values', () => {
    expect(encodeShareState({})).toBe('')
    expect(encodeShareState({ healthLayer: true, tour: false, clientId: null, camera: null })).toBe('')
  })

  it('ignores garbage on decode', () => {
    expect(decodeShareState('#not&even=params%%%')).toEqual({})
    expect(decodeShareState('')).toEqual({})
    expect(decodeShareState('#t=neon&c=DROP TABLE&cam=a,b,c&s=bogus&h=2')).toEqual({})
  })

  it('rejects out-of-range cameras', () => {
    expect(decodeShareState('#cam=200,14.5,11').camera).toBeUndefined()
    expect(decodeShareState('#cam=121,95,11').camera).toBeUndefined()
    expect(decodeShareState('#cam=121,14.5,99').camera).toBeUndefined()
  })

  it('filters statuses to known keys', () => {
    expect(decodeShareState('#s=operational.bogus').statuses).toEqual(['operational'])
  })
})

describe('trouble axes', () => {
  it('round-trips trouble state', () => {
    const s = {
      trouble: true, troubleMode: 'cumulative' as const, troubleStep: 4,
      troubleUnit: 'week' as const, troubleCats: ['critical', 'awol'],
      troubleWeighted: true, troubleResolved: 'unresolved' as const,
    }
    const decoded = decodeShareState(encodeShareState(s))
    expect(decoded.trouble).toBe(true)
    expect(decoded.troubleMode).toBe('cumulative')
    expect(decoded.troubleStep).toBe(4)
    expect(decoded.troubleUnit).toBe('week')
    expect(decoded.troubleCats).toEqual(['critical', 'awol'])
    expect(decoded.troubleWeighted).toBe(true)
    expect(decoded.troubleResolved).toBe('unresolved')
  })
  it('drops unknown category keys defensively', () => {
    const decoded = decodeShareState('trc=critical.bogus.awol')
    expect(decoded.troubleCats).toEqual(['critical', 'awol'])
  })
})

describe('typhoon axis', () => {
  it('round-trips the typhoon axis', () => {
    expect(decodeShareState(encodeShareState({ typhoon: true }))).toMatchObject({ typhoon: true })
    expect(encodeShareState({ typhoon: true })).toContain('ty=1')
    expect(decodeShareState('').typhoon).toBeUndefined()
  })
})

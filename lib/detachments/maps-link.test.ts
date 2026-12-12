import { describe, it, expect } from 'vitest'
import { parseMapsLink } from './maps-link'

describe('parseMapsLink', () => {
  it('parses a bare "lat,lng" pair', () => {
    expect(parseMapsLink('14.5995,120.9842')).toEqual({ kind: 'coords', lat: 14.5995, lng: 120.9842 })
    expect(parseMapsLink('  14.5995 , 120.9842 ')).toEqual({ kind: 'coords', lat: 14.5995, lng: 120.9842 })
  })

  it('parses an @lat,lng,zoom path URL', () => {
    expect(parseMapsLink('https://www.google.com/maps/place/X/@14.55,121.02,17z/data=!3m1'))
      .toEqual({ kind: 'coords', lat: 14.55, lng: 121.02 })
  })

  it('parses a ?q=lat,lng and &query=lat,lng URL', () => {
    expect(parseMapsLink('https://maps.google.com/?q=14.6,120.99')).toEqual({ kind: 'coords', lat: 14.6, lng: 120.99 })
    expect(parseMapsLink('https://www.google.com/maps/search/?api=1&query=10.31,123.89'))
      .toEqual({ kind: 'coords', lat: 10.31, lng: 123.89 })
  })

  it('parses the !3d<lat>!4d<lng> embed fragment', () => {
    expect(parseMapsLink('https://www.google.com/maps/place/Foo/data=!4m5!3m4!1s0x0!8m2!3d14.5764!4d121.0851'))
      .toEqual({ kind: 'coords', lat: 14.5764, lng: 121.0851 })
  })

  it('signals a short link that needs server-side resolution', () => {
    expect(parseMapsLink('https://maps.app.goo.gl/abcd1234')).toEqual({ kind: 'short-link', url: 'https://maps.app.goo.gl/abcd1234' })
    expect(parseMapsLink('https://goo.gl/maps/xyz')).toEqual({ kind: 'short-link', url: 'https://goo.gl/maps/xyz' })
  })

  it('returns "none" for a place URL with no coordinates and for junk', () => {
    expect(parseMapsLink('https://www.google.com/maps/place/Some+Mall+Manila')).toEqual({ kind: 'none' })
    expect(parseMapsLink('not a link at all')).toEqual({ kind: 'none' })
    expect(parseMapsLink('')).toEqual({ kind: 'none' })
  })

  it('rejects out-of-range coordinates as none', () => {
    expect(parseMapsLink('999,999')).toEqual({ kind: 'none' })
  })
})

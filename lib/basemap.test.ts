import { describe, expect, it } from 'vitest'
import { cartoRasterUrl, createTileErrorTrip, fallbackStyleUrl, withCartoKey } from './basemap'

describe('cartoRasterUrl', () => {
  it('builds the keyed raster template', () => {
    expect(cartoRasterUrl('light_all', 'abc')).toBe(
      'https://basemaps.cartocdn.com/rastertiles/light_all/{z}/{x}/{y}{r}.png?key=abc',
    )
  })

  it('omits the key param when no key is configured', () => {
    expect(cartoRasterUrl('dark_all', null)).toBe(
      'https://basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}{r}.png',
    )
  })

  it('url-encodes the key', () => {
    expect(cartoRasterUrl('light_all', 'a b&c')).toMatch(/\?key=a%20b%26c$/)
  })
})

describe('withCartoKey', () => {
  it('keys CARTO style, tiles.json, vector-tile, sprite and glyph requests', () => {
    for (const url of [
      'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
      'https://tiles.basemaps.cartocdn.com/vector/carto.streets/v1/tiles.json',
      'https://tiles-a.basemaps.cartocdn.com/vectortiles/carto.streets/v1/6/53/30.mvt',
      'https://tiles.basemaps.cartocdn.com/fonts/Montserrat%20Medium/0-255.pbf',
    ]) {
      expect(withCartoKey(url, 'k')).toBe(`${url}?key=k`)
    }
  })

  it('appends with & when the URL already has a query', () => {
    expect(withCartoKey('https://tiles.basemaps.cartocdn.com/x.json?v=1', 'k')).toBe(
      'https://tiles.basemaps.cartocdn.com/x.json?v=1&key=k',
    )
  })

  it('leaves non-CARTO and look-alike hosts alone', () => {
    for (const url of [
      'https://tile.openstreetmap.org/6/53/30.png',
      'https://basemaps.cartocdn.com.evil.test/x.png',
      'https://evilbasemaps.cartocdn.com/x.png',
      'data:image/png;base64,AAAA',
      'not a url',
    ]) {
      expect(withCartoKey(url, 'k')).toBe(url)
    }
  })

  it('does not double-key and is a no-op without a key', () => {
    const keyed = 'https://basemaps.cartocdn.com/gl/x/style.json?key=k'
    expect(withCartoKey(keyed, 'k')).toBe(keyed)
    expect(withCartoKey('https://basemaps.cartocdn.com/gl/x/style.json', null)).toBe(
      'https://basemaps.cartocdn.com/gl/x/style.json',
    )
  })
})

describe('createTileErrorTrip', () => {
  it('trips once, on the threshold-th error', () => {
    let trips = 0
    const onError = createTileErrorTrip(() => { trips += 1 }, 3)
    onError(); onError()
    expect(trips).toBe(0)
    onError()
    expect(trips).toBe(1)
    onError(); onError()
    expect(trips).toBe(1)
  })
})

describe('fallbackStyleUrl', () => {
  it('maps the light CARTO style to a light fallback, everything else to dark', () => {
    expect(fallbackStyleUrl('https://basemaps.cartocdn.com/gl/positron-gl-style/style.json')).toMatch(/positron$/)
    expect(fallbackStyleUrl('https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json')).toMatch(/dark$/)
    expect(fallbackStyleUrl('https://basemaps.cartocdn.com/gl/dark-matter-nolabels-gl-style/style.json')).toMatch(/dark$/)
  })
})

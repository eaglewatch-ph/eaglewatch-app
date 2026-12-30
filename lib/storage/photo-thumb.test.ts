import { describe, expect, it } from 'vitest'
import { THUMB_MAX_DIM, isThumbKey, originalKeyOf, thumbDims, thumbKeyFor, thumbUrlFor } from './photo-thumb'

const BASE = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'

describe('thumbKeyFor', () => {
  it('names the thumbnail <full key>.thumb.jpg', () => {
    expect(thumbKeyFor('photos', 'a/b.jpg')).toBe('a/b.jpg.thumb.jpg')
    expect(thumbKeyFor('photos', 'guard-soundoffs/u1/1-eu1.png')).toBe('guard-soundoffs/u1/1-eu1.png.thumb.jpg')
  })
  it('refuses guard-movements/ keys, other buckets, existing thumbnails and empty keys', () => {
    expect(thumbKeyFor('photos', 'guard-movements/s1/u1/m.jpg')).toBeNull()
    expect(thumbKeyFor('videos', 'a/b.mp4')).toBeNull()
    expect(thumbKeyFor('movement-documents', 'guard-movements/s1/u1/m.jpg')).toBeNull()
    expect(thumbKeyFor('client-logos', 'a.png')).toBeNull()
    expect(thumbKeyFor('photos', 'a/b.jpg.thumb.jpg')).toBeNull()
    expect(thumbKeyFor('photos', '')).toBeNull()
  })
  it('only the leading guard-movements/ segment is refused', () => {
    expect(thumbKeyFor('photos', 'uir/guard-movements/x.jpg')).toBe('uir/guard-movements/x.jpg.thumb.jpg')
  })
})

describe('thumb names', () => {
  it('isThumbKey / originalKeyOf are inverses of thumbKeyFor', () => {
    expect(isThumbKey('a/b.jpg.thumb.jpg')).toBe(true)
    expect(isThumbKey('a/b.jpg')).toBe(false)
    expect(originalKeyOf('a/b.jpg.thumb.jpg')).toBe('a/b.jpg')
    expect(originalKeyOf('a/b.jpg')).toBeNull()
    expect(originalKeyOf(thumbKeyFor('photos', 'x/y z.jpg')!)).toBe('x/y z.jpg')
  })
})

describe('thumbUrlFor', () => {
  it('appends the suffix to the stored (encoded) key, keeping a query string', () => {
    expect(thumbUrlFor(`${BASE}sound/u1/1.jpg`)).toBe(`${BASE}sound/u1/1.jpg.thumb.jpg`)
    expect(thumbUrlFor(`${BASE}sound/u1/my%20photo.jpg?t=1`)).toBe(`${BASE}sound/u1/my%20photo.jpg.thumb.jpg?t=1`)
  })
  it('returns null where no thumbnail applies', () => {
    expect(thumbUrlFor(`${BASE}guard-movements/s1/u1/m.jpg`)).toBeNull()
    expect(thumbUrlFor(`${BASE}guard-movements%2Fs1/u1/m.jpg`)).toBeNull()
    expect(thumbUrlFor(`${BASE}a/b.jpg.thumb.jpg`)).toBeNull()
    expect(thumbUrlFor('http://127.0.0.1:54321/storage/v1/object/public/videos/a.mp4')).toBeNull()
    expect(thumbUrlFor('http://127.0.0.1:54321/storage/v1/object/public/movement-documents/guard-movements/s/u/m.jpg')).toBeNull()
    expect(thumbUrlFor('blob:http://localhost/abc')).toBeNull()
    expect(thumbUrlFor('uir/u1/1.jpg')).toBeNull()
    expect(thumbUrlFor(null)).toBeNull()
    expect(thumbUrlFor('')).toBeNull()
  })
  // Failure caught: a card showing a photo stored as the app's own link downloads the full-size original, or asks for a thumbnail
  // of an address that is not a photo.
  it("names the thumbnail of the app's own link, relative or absolute, and nothing else under /media/", () => {
    expect(thumbUrlFor('/media/photos/sound/u1/1.jpg')).toBe('/media/photos/sound/u1/1.jpg.thumb.jpg')
    expect(thumbUrlFor('https://app.example.test/media/photos/sound/u1/1.jpg')).toBe('https://app.example.test/media/photos/sound/u1/1.jpg.thumb.jpg')
    for (const none of ['/media/videos/a/b.mp4', '/media/photos/guard-movements/s1/u1/m.jpg', '/media/photos/a/b.jpg.thumb.jpg',
      '/media/photos/a/b.jpg?x=1', '/media/photos/a/b%20c.jpg']) expect([none, thumbUrlFor(none)]).toEqual([none, null])
  })
  it('survives an undecodable key (%E0%A4%A) without throwing', () => {
    expect(thumbUrlFor(`${BASE}a/bad%E0%A4%A.jpg`)).toBe(`${BASE}a/bad%E0%A4%A.jpg.thumb.jpg`)
  })
})

describe('thumbDims', () => {
  it('scales the longest side to 320 keeping the aspect ratio', () => {
    expect(thumbDims(1280, 960)).toEqual({ width: 320, height: 240 })
    expect(thumbDims(960, 1280)).toEqual({ width: 240, height: 320 })
  })
  it('never enlarges, never returns 0 for a real image, 0 for nothing', () => {
    expect(thumbDims(200, 100)).toEqual({ width: 200, height: 100 })
    expect(thumbDims(10000, 10)).toEqual({ width: THUMB_MAX_DIM, height: 1 })
    expect(thumbDims(0, 100)).toEqual({ width: 0, height: 0 })
    expect(thumbDims(NaN, 100)).toEqual({ width: 0, height: 0 })
  })
})

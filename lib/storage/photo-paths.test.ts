import { describe, it, expect } from 'vitest'
import { extractPhotoPaths } from './photo-paths'

// The grammar itself is covered in media-ref.test.ts; these pin what a removal list is built from.
describe('extractPhotoPaths', () => {
  // Failure caught: an undo of a just-uploaded photo removes nothing, leaving the file behind.
  it('names the object for a public link, the non-public object form, an app link and a bare path', () => {
    expect(extractPhotoPaths([
      'https://x.supabase.co/storage/v1/object/public/photos/uir/abc.jpg',
      'https://x.supabase.co/storage/v1/object/photos/ci/def.png',
      '/media/photos/uir/app.jpg',
      'uir/bare.jpg',
    ])).toEqual(['uir/abc.jpg', 'ci/def.png', 'uir/app.jpg', 'uir/bare.jpg'])
  })
  it('flattens arrays + scalars, drops null/empty and dedupes two spellings of one object', () => {
    expect(extractPhotoPaths([
      null,
      '',
      'https://x/storage/v1/object/public/photos/uir/a.jpg',
      ['uir/a.jpg', null, 'uir/b.jpg'],
    ])).toEqual(['uir/a.jpg', 'uir/b.jpg'])
  })
  // Failure caught: a video's or a foreign link's name is removed from the photos bucket.
  it('never names another bucket, a signed link or an external link', () => {
    expect(extractPhotoPaths([
      '/media/videos/incidents/video/u/v.mp4',
      'https://x/storage/v1/object/sign/photos/uir/a.jpg?token=t',
      'https://example.test/photos/uir/a.jpg',
      'movement-documents/guard-movements/a.pdf',
    ])).toEqual([])
  })
})

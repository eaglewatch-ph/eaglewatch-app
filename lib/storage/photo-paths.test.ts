import { describe, it, expect } from 'vitest'
import { extractPhotoPaths } from './photo-paths'

describe('extractPhotoPaths', () => {
  it('extracts the path after /photos/ from a public URL', () => {
    expect(extractPhotoPaths([
      'https://x.supabase.co/storage/v1/object/public/photos/uir/abc.jpg',
    ])).toEqual(['uir/abc.jpg'])
  })
  it('handles the non-public object URL form', () => {
    expect(extractPhotoPaths([
      'https://x.supabase.co/storage/v1/object/photos/ci/def.png',
    ])).toEqual(['ci/def.png'])
  })
  it('passes through a bare storage path unchanged', () => {
    expect(extractPhotoPaths(['uir/bare.jpg'])).toEqual(['uir/bare.jpg'])
  })
  it('flattens arrays + scalars and drops null/empty', () => {
    expect(extractPhotoPaths([
      null,
      '',
      'https://x/storage/v1/object/public/photos/a.jpg',
      ['https://x/storage/v1/object/public/photos/b.jpg', null],
    ])).toEqual(['a.jpg', 'b.jpg'])
  })
  it('dedupes repeated paths', () => {
    expect(extractPhotoPaths([
      'https://x/storage/v1/object/public/photos/dup.jpg',
      'dup.jpg',
    ])).toEqual(['dup.jpg'])
  })
})

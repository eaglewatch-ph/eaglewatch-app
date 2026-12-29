import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { isCanonicalMediaLink, isMediaLike, mediaOwnerId, mediaPath, parseMediaRef, sameMediaKey, type MediaBucket } from './media-ref'

// One table read by this file AND by the SQL arms spec of public.storage_ref_candidates, so the two readers cannot drift apart.
// `display` = what parseMediaRef returns, `sql` = every (bucket, name) pair SQL returns, `owner` = mediaOwnerId of `display`.
type Row = { name: string; value: string; default: MediaBucket; display: [string, string] | null; sql: [string, string][]; owner: string | null }
const rows = JSON.parse(readFileSync('lib/storage/media-ref.fixture.json', 'utf8')) as Row[]

describe('parseMediaRef (shared fixture)', () => {
  // Failure caught: a page shows an object whose stored reference the database reads as something else, so the clean-up removes it in use.
  it.each(rows)('$name', (row) => {
    const ref = parseMediaRef(row.value, row.default)
    expect(ref && [ref.bucket, ref.key]).toEqual(row.display)
    if (ref) {
      expect(row.sql).toContainEqual([ref.bucket, ref.key])
      expect(mediaOwnerId(ref.bucket, ref.key)).toBe(row.owner)
      expect(parseMediaRef(mediaPath(ref))).toEqual(ref)
    }
  })

  it('reads nothing from an empty value', () => {
    for (const v of [null, undefined, '']) expect(parseMediaRef(v)).toBeNull()
  })
})

describe('isMediaLike', () => {
  // Failure caught: a spelling parseMediaRef refuses but a browser still resolves to one of our objects is rendered with no parsed key.
  it('flags every refused spelling of a stored-object address, and leaves other links alone', () => {
    const plain = ['one-segment bare key', 'private document reference', 'external link', 'data link', 'bundled asset',
      'bare key with a query', 'bare videos key with a query', 'private document reference with a query', 'bare key with a leading slash',
      'bare videos key with an encoded folder before a parent segment', 'bare key with a dot segment, ending in a space']
    for (const row of rows.filter((r) => r.display === null)) expect([row.name, isMediaLike(row.value)]).toEqual([row.name, !plain.includes(row.name)])
    expect(isMediaLike('/me\ndia/photos/a/b.jpg')).toBe(true)
  })
})

describe('isCanonicalMediaLink and sameMediaKey', () => {
  it('admits only the relative app link', () => {
    const canonical = rows.filter((r) => isCanonicalMediaLink(r.value)).map((r) => r.value)
    expect(canonical).toEqual(rows.filter((r) => r.display && r.value === `/media/${r.display[0]}/${r.display[1]}`).map((r) => r.value))
    expect(canonical.length).toBeGreaterThan(0)
  })

  it('gives every form of one object the same key', () => {
    const forms = ['a/b.jpg', '/media/photos/a/b.jpg', 'https://app.example.test/media/photos/a/b.jpg', 'https://demo.supabase.co/storage/v1/object/public/photos/a/b.jpg']
    expect(new Set(forms.map((f) => sameMediaKey(f)))).toEqual(new Set(['photos/a/b.jpg']))
    expect(sameMediaKey('a/b.jpg', 'videos')).toBe('videos/a/b.jpg')
    expect(sameMediaKey('https://example.test/x')).toBe('https://example.test/x')
  })
})

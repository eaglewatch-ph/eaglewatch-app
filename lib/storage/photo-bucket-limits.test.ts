import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  PHOTOS_MAX_BYTES, PHOTOS_ALLOWED_MIME, contentTypeFor, isAllowedPhotoUpload,
  classifyStorageRejection, classifyStorageError, storageRejectionMessage, PHOTO_TOO_LARGE_MESSAGE, PHOTO_BAD_TYPE_MESSAGE,
  hasNoRecognisedType,
} from '@/lib/storage/photo-bucket-limits'
import { VIDEO_BAD_TYPE_MESSAGE, VIDEO_TOO_LARGE_MESSAGE } from '@/lib/storage/video-bucket-limits'
import * as photoLimits from '@/lib/storage/photo-bucket-limits'

describe('photos bucket migration stays in sync with the constants', () => {
  const sql = readFileSync(
    join(process.cwd(), 'supabase/migrations/20261014130000_photos_bucket_limits.sql'), 'utf8',
  ).replace(/--.*$/gm, '')

  it('file_size_limit equals PHOTOS_MAX_BYTES', () => {
    expect(sql).toMatch(/WHERE id = 'photos'/)
    const m = sql.match(/file_size_limit\s*=\s*(\d+)/)
    expect(Number(m?.[1])).toBe(PHOTOS_MAX_BYTES)
  })

  it('allowed_mime_types equals PHOTOS_ALLOWED_MIME', () => {
    const arr = sql.match(/allowed_mime_types\s*=\s*ARRAY\[([^\]]*)\]/)?.[1] ?? ''
    const types = [...arr.matchAll(/'([^']+)'/g)].map((x) => x[1])
    expect([...types].sort()).toEqual([...PHOTOS_ALLOWED_MIME].sort())
  })
})

describe('contentTypeFor', () => {
  const f = (name: string, type = '') => ({ name, type })
  it('prefers the file own type', () => expect(contentTypeFor(f('a.png', 'image/jpeg'))).toBe('image/jpeg'))
  it.each([
    ['a.jpg', 'image/jpeg'], ['a.JPEG', 'image/jpeg'], ['a.png', 'image/png'], ['a.webp', 'image/webp'],
    ['a.heic', 'image/heic'], ['a.heif', 'image/heif'], ['a.pdf', 'application/pdf'],
    ['a.gif', 'image/gif'], ['a.BMP', 'image/bmp'], ['a.avif', 'image/avif'],
  ])('derives %s from the extension', (name, want) => expect(contentTypeFor(f(name))).toBe(want))
  it('falls back to octet-stream', () => {
    expect(contentTypeFor(f('a.exe'))).toBe('application/octet-stream')
    expect(contentTypeFor(f('noext'))).toBe('application/octet-stream')
  })
})

describe('isAllowedPhotoUpload', () => {
  it('accepts allowed types within the cap', () => {
    expect(isAllowedPhotoUpload({ name: 'a.pdf', type: '', size: 1000 })).toBe(true)
    expect(isAllowedPhotoUpload({ name: 'a.jpg', type: 'image/jpeg', size: PHOTOS_MAX_BYTES })).toBe(true)
  })
  it('rejects other types and oversize', () => {
    expect(isAllowedPhotoUpload({ name: 'a.svg', type: 'image/svg+xml', size: 10 })).toBe(false)
    expect(isAllowedPhotoUpload({ name: 'a.gif', type: 'image/gif', size: 10 })).toBe(true)
    expect(isAllowedPhotoUpload({ name: 'a.txt', type: 'text/plain', size: 10 })).toBe(false)
    expect(isAllowedPhotoUpload({ name: 'a.jpg', type: 'image/jpeg', size: PHOTOS_MAX_BYTES + 1 })).toBe(false)
  })
})

describe('classifyStorageError (supabase-js StorageError)', () => {
  it('reads statusCode 413/415 and the message', () => {
    expect(classifyStorageError({ message: 'x', status: 400, statusCode: '413' })).toBe('too-large')
    expect(classifyStorageError({ message: 'x', status: 400, statusCode: '415' })).toBe('bad-type')
    expect(classifyStorageError({ message: 'The object exceeded the maximum allowed size' })).toBe('too-large')
    expect(classifyStorageError({ message: 'mime type text/plain is not supported' })).toBe('bad-type')
  })
  it('returns null otherwise', () => {
    expect(classifyStorageError({ message: 'Bucket not found', status: 404, statusCode: '404' })).toBeNull()
    expect(classifyStorageError(null)).toBeNull()
  })
})

describe('classifyStorageRejection', () => {
  it('reads the HTTP 400 + JSON shape storage-api really returns', () => {
    expect(classifyStorageRejection(400, '{"statusCode":"413","error":"Payload too large","code":"EntityTooLarge"}')).toBe('too-large')
    expect(classifyStorageRejection(400, '{"statusCode":"415","error":"invalid_mime_type","code":"InvalidMimeType"}')).toBe('bad-type')
  })
  it('also accepts bare HTTP 413 / 415', () => {
    expect(classifyStorageRejection(413, '')).toBe('too-large')
    expect(classifyStorageRejection(415, 'nope')).toBe('bad-type')
  })
  it('returns null for anything else', () => {
    expect(classifyStorageRejection(400, '{"statusCode":"400","error":"Bad Request"}')).toBeNull()
    expect(classifyStorageRejection(500, '')).toBeNull()
    expect(classifyStorageRejection(403, 'not json')).toBeNull()
  })
  it('maps to the clear messages', () => {
    expect(storageRejectionMessage('too-large')).toBe(PHOTO_TOO_LARGE_MESSAGE)
    expect(storageRejectionMessage('bad-type')).toBe(PHOTO_BAD_TYPE_MESSAGE)
  })
  it('is bucket-aware: the videos bucket gets the video wording, every other bucket the photo wording', () => {
    expect(storageRejectionMessage('too-large', 'videos')).toBe(VIDEO_TOO_LARGE_MESSAGE)
    expect(storageRejectionMessage('bad-type', 'videos')).toBe(VIDEO_BAD_TYPE_MESSAGE)
    for (const bucket of ['photos', 'movement-documents', 'client-logos', undefined]) {
      expect(storageRejectionMessage('too-large', bucket)).toBe(PHOTO_TOO_LARGE_MESSAGE)
      expect(storageRejectionMessage('bad-type', bucket)).toBe(PHOTO_BAD_TYPE_MESSAGE)
    }
  })
})

describe('a type-less, unrecognised video pick is refused, never guessed as video/mp4 (#1972)', () => {
  it('there is no video fallback type any more', () => {
    expect('VIDEO_FALLBACK_MIME' in photoLimits).toBe(false)
  })
  it.each([
    [{ name: 'VID_0001', type: '' }], [{ name: 'clip.xyz', type: '' }], [{ name: '', type: '' }], [{ name: 'noext', type: '   ' }],
  ])('hasNoRecognisedType(%j) is true', (file) => expect(hasNoRecognisedType(file)).toBe(true))
  it.each([
    [{ name: 'VID_0001', type: 'video/mp4' }], [{ name: 'a.MOV', type: '' }], [{ name: 'a.webm', type: '' }], [{ name: 'a.3gp', type: '' }],
    [{ name: 'a.jpg', type: 'image/jpeg' }], [{ name: 'clip.avi', type: '' }],   // recognised (storage refuses avi with a type error)
  ])('hasNoRecognisedType(%j) is false', (file) => expect(hasNoRecognisedType(file)).toBe(false))
})

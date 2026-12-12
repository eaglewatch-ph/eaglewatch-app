import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  VIDEOS_MAX_BYTES, VIDEOS_ALLOWED_MIME, isVideoOnlyAccept,
} from '@/lib/storage/video-bucket-limits'
import { contentTypeFor } from '@/lib/storage/photo-bucket-limits'
import { safeExtension } from '@/lib/storage/safe-extension'

describe('videos bucket migration stays in sync with the constants', () => {
  const sql = readFileSync(
    join(process.cwd(), 'supabase/migrations/20261019121600_videos_bucket_limits.sql'), 'utf8',
  ).replace(/--.*$/gm, '')

  it('targets the videos bucket only', () => {
    expect(sql).toMatch(/WHERE id = 'videos'/)
    expect(sql).not.toMatch(/'photos'/)
  })

  it('file_size_limit equals VIDEOS_MAX_BYTES (the client 50 MB cap)', () => {
    const m = sql.match(/file_size_limit\s*=\s*(\d+)/)
    expect(Number(m?.[1])).toBe(VIDEOS_MAX_BYTES)
    expect(VIDEOS_MAX_BYTES).toBe(50 * 1024 * 1024)
  })

  it('allowed_mime_types equals VIDEOS_ALLOWED_MIME', () => {
    const arr = sql.match(/allowed_mime_types\s*=\s*ARRAY\[([^\]]*)\]/)?.[1] ?? ''
    const types = [...arr.matchAll(/'([^']+)'/g)].map((x) => x[1])
    expect([...types].sort()).toEqual([...VIDEOS_ALLOWED_MIME].sort())
  })
})

describe('video extensions resolve to an allowed MIME (type-less offline-queue blobs)', () => {
  it.each([
    ['clip.mp4', 'video/mp4'], ['clip.MOV', 'video/quicktime'], ['clip.webm', 'video/webm'],
    ['clip.3gp', 'video/3gpp'], ['clip.m4v', 'video/x-m4v'],
  ])('contentTypeFor(%s) → %s', (name, want) => {
    expect(contentTypeFor({ name, type: '' })).toBe(want)
    expect((VIDEOS_ALLOWED_MIME as readonly string[]).includes(want)).toBe(true)
  })
  it('a file own type still wins', () => {
    expect(contentTypeFor({ name: 'clip.mov', type: 'video/mp4' })).toBe('video/mp4')
  })
  it('every allowed MIME has a safeExtension mapping (no extension-less fallback)', () => {
    for (const mime of VIDEOS_ALLOWED_MIME) {
      const ext = safeExtension({ name: 'noext', type: mime }, 'zzz')
      expect(ext, mime).not.toBe('zzz')
      expect(contentTypeFor({ name: `x.${ext}`, type: '' }), mime).toBe(mime)
    }
  })
})

describe('isVideoOnlyAccept', () => {
  it('is true only when every token is video/*', () => {
    expect(isVideoOnlyAccept('video/*')).toBe(true)
    expect(isVideoOnlyAccept('video/mp4, video/quicktime')).toBe(true)
    expect(isVideoOnlyAccept('image/*')).toBe(false)
    expect(isVideoOnlyAccept('video/*,image/*')).toBe(false)
    expect(isVideoOnlyAccept('')).toBe(false)
    expect(isVideoOnlyAccept(undefined)).toBe(false)
  })
})

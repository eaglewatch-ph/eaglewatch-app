'use client'

// Browser-direct video uploads to the Supabase `videos` bucket. Mirrors
// lib/storage/upload-photo.ts. Videos must use this path because Vercel
// server actions cap request bodies at 4.5 MB and even compressed mobile
// clips exceed that — going browser → Supabase Storage skips Vercel
// entirely.

import { contentTypeFor, hasNoRecognisedType } from '@/lib/storage/photo-bucket-limits'
import { VIDEO_BAD_TYPE_MESSAGE } from '@/lib/storage/video-bucket-limits'
import { safeExtension } from '@/lib/storage/safe-extension'
import { createClient } from '@/lib/supabase/client'
import { mediaPath } from '@/lib/storage/media-ref'

const BUCKET = 'videos'

export type VideoUploadResult =
  | { ok: true; url: string }
  | { ok: false; error: string }

export type MultiVideoUploadResult =
  | { ok: true; urls: string[] }
  | { ok: false; error: string }

export async function uploadVideoDirect(
  file: File,
  userId: string,
  folder: string,
): Promise<VideoUploadResult> {
  if (!file || file.size === 0) return { ok: false, error: 'No file' }
  // A type-less, unrecognised video is refused (never guessed as video/mp4), like every other video pick path (#1972).
  if (hasNoRecognisedType(file)) return { ok: false, error: VIDEO_BAD_TYPE_MESSAGE }
  const supabase = createClient()
  const ext = safeExtension(file, 'mp4')
  const path = `${folder}/${userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
  const { error } = await supabase.storage.from(BUCKET).upload(path, file, {
    contentType: contentTypeFor(file),
  })
  if (error) return { ok: false, error: error.message }
  const url = mediaPath({ bucket: BUCKET, key: path })
  return { ok: true, url }
}

export async function uploadVideosDirect(
  files: File[],
  userId: string,
  folder: string,
): Promise<MultiVideoUploadResult> {
  const valid = files.filter((f) => f && f.size > 0)
  if (valid.length === 0) return { ok: true, urls: [] }
  const results = await Promise.all(valid.map((f) => uploadVideoDirect(f, userId, folder)))
  const failed = results.find((r) => !r.ok) as Extract<VideoUploadResult, { ok: false }> | undefined
  if (failed) return { ok: false, error: failed.error }
  return { ok: true, urls: (results as Array<Extract<VideoUploadResult, { ok: true }>>).map((r) => r.url) }
}

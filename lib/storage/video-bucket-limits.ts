// Limits of the public `videos` storage bucket. No imports — safe in client
// components, server code and tests. The extension → MIME map lives in
// photo-bucket-limits.ts (`contentTypeFor`), shared by every direct uploader.

// Keep in sync with supabase/migrations/20261019121600_videos_bucket_limits.sql
// (video-bucket-limits.test.ts reads that file and fails on drift).
export const VIDEOS_MAX_BYTES = 50 * 1024 * 1024
export const VIDEOS_ALLOWED_MIME = [
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/3gpp',
  'video/x-m4v',
] as const

export const VIDEO_TOO_LARGE_MESSAGE = 'This video is too large (max 50 MB).'
export const VIDEO_BAD_TYPE_MESSAGE =
  "This file isn't a video we accept — pick an MP4, MOV, WebM, 3GP or M4V video."

/** Is every token of an `<input accept>` value a `video/*` type? (a video-only picker) */
export function isVideoOnlyAccept(accept: string | null | undefined): boolean {
  const tokens = (accept ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
  return tokens.length > 0 && tokens.every((t) => t.startsWith('video/'))
}

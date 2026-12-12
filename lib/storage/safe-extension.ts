// The file extension used when building a Storage object path from an upload.
//
// `file.name.split('.').pop()` returned the WHOLE name for a file without a dot
// ("my photo" → "my photo"), so the object key could carry spaces or non-ASCII.
// getPublicUrl percent-encodes the key while storage.objects.name stays raw, so
// the orphan cleanup (get_orphan_storage_paths) could never match the stored
// URL to its object and would delete a photo that is still referenced.
// Every extension is therefore reduced to 1–5 lowercase [a-z0-9] characters,
// falling back to the MIME type, then to the caller's default.

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'application/pdf': 'pdf',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/3gpp': '3gp',
  'video/x-m4v': 'm4v',
}

const SAFE = /^[a-z0-9]{1,5}$/

export function safeExtension(
  file: { name?: string | null; type?: string | null },
  fallback: string,
): string {
  const name = file.name ?? ''
  const dot = name.lastIndexOf('.')
  if (dot > 0 && dot < name.length - 1) {
    const fromName = name.slice(dot + 1).toLowerCase()
    if (SAFE.test(fromName)) return fromName
  }
  const fromMime = MIME_EXT[(file.type ?? '').toLowerCase()]
  return fromMime ?? fallback
}

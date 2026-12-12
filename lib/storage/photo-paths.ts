// lib/storage/photo-paths.ts
// Pure: turn a mix of public photo URLs / bare paths (scalars or arrays) into
// the de-duplicated set of storage object paths within the `photos` bucket, for
// supabase.storage.from('photos').remove(paths). Mirrors the /\/photos\/(.+)$/
// regex used throughout the app's storage-removal call sites.

export const PHOTOS_BUCKET = 'photos'

/** A path *inside* the photos bucket, or null if the input isn't a photos ref. */
function toPath(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  const m = trimmed.match(/\/photos\/(.+)$/)
  if (m) return m[1]
  // Already a bare path (no scheme) → use as-is.
  if (!/^https?:\/\//i.test(trimmed)) return trimmed
  return null
}

export function extractPhotoPaths(
  inputs: Array<string | null | undefined | Array<string | null | undefined>>,
): string[] {
  const out = new Set<string>()
  for (const item of inputs) {
    const arr = Array.isArray(item) ? item : [item]
    for (const u of arr) {
      if (!u) continue
      const p = toPath(u)
      if (p) out.add(p)
    }
  }
  return Array.from(out)
}

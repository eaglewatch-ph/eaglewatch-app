// lib/clients/logo.ts
//
// Pure helpers for the client logo pipeline (Map Program Track C, spec §6).
// No imports — safe in client components, server components, and tests.
//
// The monogram hashes the client NAME (not the id, unlike GuardThumbnail's
// hueFor) so the same brand renders the same color on every surface that
// only knows the name (showcase rail, future public pages).

export const LOGO_ACCEPT = 'image/png,image/jpeg,image/webp'
// Keep in sync with the client-logos bucket's file_size_limit (2 MB).
export const LOGO_MAX_BYTES = 2 * 1024 * 1024

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

/** Deterministic 2-letter initials from a client/company name. */
export function clientInitials(name: string | null | undefined): string {
  if (!name) return '?'
  // Keep only letters/digits per word; drop words with none (e.g. "&").
  const words = name
    .trim()
    .split(/\s+/)
    .map((w) => [...w].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).join(''))
    .filter(Boolean)
  if (words.length === 0) return '?'
  if (words.length === 1) {
    const w = words[0]
    return (w[0] + (w[1] ?? '')).toUpperCase()
  }
  return (words[0][0] + words[1][0]).toUpperCase()
}

/** Deterministic hue (0-359) hashed from the client name. */
export function clientHue(name: string): number {
  if (!name) return 0 // empty → hue 0; consistent with clientInitials('') → '?'
  let h = 0
  for (let i = 0; i < name.length; i++) h = ((h << 5) - h + name.charCodeAt(i)) | 0
  return Math.abs(h) % 360
}

/** Monogram background color for a client name. */
export function clientColor(name: string): string {
  return `hsl(${clientHue(name)} 55% 45%)`
}

/** File extension for an allowed logo MIME type; null = not allowed. */
export function logoExtFor(mime: string): string | null {
  return EXT_BY_MIME[mime] ?? null
}

/**
 * Versioned object path inside the client-logos bucket. A fresh timestamp per
 * upload means replacements get a new URL (no stale CDN-cached logo).
 */
export function logoObjectPath(clientId: string, ext: string, ts: number): string {
  return `${clientId}/logo-${ts}.${ext}`
}

/** Object path from a client-logos public URL (for replace/remove cleanup). */
export function logoPathFromPublicUrl(url: string): string | null {
  const marker = '/storage/v1/object/public/client-logos/'
  const idx = url.indexOf(marker)
  if (idx === -1) return null
  const raw = url.slice(idx + marker.length)
  if (!raw) return null
  try {
    return raw.split('/').map((s) => decodeURIComponent(s)).join('/')
  } catch {
    return null
  }
}

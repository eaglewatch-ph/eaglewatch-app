// lib/notifications/most-recent.ts
/** Pure: the later of two nullable ISO timestamps (or null if both absent). */
export function mostRecent(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null
  if (!b) return a
  return Date.parse(a) >= Date.parse(b) ? a : b
}

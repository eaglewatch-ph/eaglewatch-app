// lib/offline/relative-time.ts
// Pure relative-time formatter for the offline hub's "saved N ago" labels.
// Deterministic + side-effect free (now is injectable) so it unit-tests cleanly.
// Coarse buckets only — the hub doesn't need second-precision.

const SEC = 1000
const MIN = 60 * SEC
const HR = 60 * MIN
const DAY = 24 * HR

export function formatSavedAgo(savedAt: number, now: number): string {
  const diff = Math.max(0, now - savedAt) // clamp clock skew to "just now"
  if (diff < MIN) return 'just now'
  if (diff < HR) {
    const m = Math.floor(diff / MIN)
    return `${m} min ago`
  }
  if (diff < DAY) {
    const h = Math.floor(diff / HR)
    return `${h} hr ago`
  }
  const d = Math.floor(diff / DAY)
  return `${d} ${d === 1 ? 'day' : 'days'} ago`
}

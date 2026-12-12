// lib/ai-grammar/batch-age.ts
// Plain-English "how long has this batch been stuck" — pure, client-safe.
// The age is computed ONCE on the server (whole hours) and passed down as a
// number, so the server render and the browser render can never disagree.
export function ageHoursSince(createdAtIso: string, nowMs: number): number {
  const t = Date.parse(createdAtIso)
  if (!Number.isFinite(t)) return 0
  return Math.max(0, Math.floor((nowMs - t) / 3_600_000))
}

export function stuckAgeLabel(ageHours: number): string {
  const h = Math.max(0, Math.floor(ageHours))
  if (h < 48) return `stuck ${h} hour${h === 1 ? '' : 's'}`
  const d = Math.floor(h / 24)
  return `stuck ${d} day${d === 1 ? '' : 's'}`
}

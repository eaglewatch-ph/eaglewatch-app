// lib/ui/row-selection.ts
// Pure helpers for row-selection UX. Kept separate from the React hook so the
// range math is unit-testable without a renderer.

/**
 * Inclusive range of ids between `a` and `b` in display order (either order).
 * If the anchor `a` is no longer on the page, returns just `[b]` (or [] when
 * `b` is also gone) — the shift-click degrades to a plain toggle of the target.
 */
export function rangeBetween(orderedIds: string[], a: string, b: string): string[] {
  const ib = orderedIds.indexOf(b)
  if (ib === -1) return []
  const ia = orderedIds.indexOf(a)
  if (ia === -1) return [b]
  const [lo, hi] = ia <= ib ? [ia, ib] : [ib, ia]
  return orderedIds.slice(lo, hi + 1)
}

import type { EpisodeWithContext } from './types'

/**
 * Display order for the profile timeline:
 *   1. Open episodes (exit_reason IS NULL) first
 *   2. Then by start_date DESC NULLS LAST (most recent first; legacy unknowns trail)
 *   3. Then by end_date DESC NULLS LAST (deterministic tiebreaker)
 *
 * Pure — no DB or side effects.
 */
export function sortEpisodesForTimeline(rows: EpisodeWithContext[]): EpisodeWithContext[] {
  return [...rows].sort((a, b) => {
    const aOpen = a.exit_reason === null
    const bOpen = b.exit_reason === null
    if (aOpen !== bOpen) return aOpen ? -1 : 1

    const aStart = a.start_date ?? ''
    const bStart = b.start_date ?? ''
    if (aStart !== bStart) return bStart.localeCompare(aStart)

    const aEnd = a.end_date ?? ''
    const bEnd = b.end_date ?? ''
    return bEnd.localeCompare(aEnd)
  })
}

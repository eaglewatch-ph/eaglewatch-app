// Which detachments a bulk chase pack prints a PAGE for.
//
// The pack gives every detachment its own page-run so a supervisor can tear
// off their own sheet — a deliberate hard floor of one page per site, and the
// point rather than an inefficiency. Measured on prod 2026-08-27 the median
// site has 2 guards to chase and 73% of sites have 4 or fewer, so that floor
// spends roughly three quarters of the pack's pages on under a fifth of the
// work. Scoping is the only lever that moves it without giving up tear-off.
//
// Scoping never DROPS a site: the cover index still lists every one, and the
// excluded sites each still have their own on-demand sheet at
// /dashboard/admin/deployment/expiring-files/detachment/[id]/pdf.

/** Unscoped — every site gets a page. Today's behaviour, and the default so an
 *  existing bookmark is unaffected. */
export const DEFAULT_MIN_GUARDS = 1

/** Thresholds offered on screen. Free numeric entry buys nothing here: the
 *  useful cuts are coarse and the operator has no way to know what "7" would
 *  do that "5" would not. */
export const PACK_MIN_GUARDS_PRESETS = [1, 3, 5, 10] as const

/** `?minGuards=` → a threshold >= 1. Anything unparseable degrades to the
 *  unscoped default rather than erroring — a pack that prints too much is
 *  recoverable, a 4xx in a new tab is not. Mirrors `parseDocTypesParam`.
 *
 *  `parseInt(raw, 10)` (not `parseFloat`) deliberately: `parseFloat` admits
 *  scientific notation, so `'1e3'` would parse as a finite 1000 and sail
 *  past the `isFinite` guard — the opposite of "unparseable degrades to the
 *  default". `parseInt` with a pinned radix stops at the first non-digit,
 *  which both floors a decimal (`'5.9'` → 5) and defangs scientific
 *  notation / hex (`'1e3'`, `'0x10'` → below 1 → default) in one move. */
export function parseMinGuardsParam(raw: string | null | undefined): number {
  const n = Number.parseInt((raw ?? '').trim(), 10)
  if (!Number.isFinite(n)) return DEFAULT_MIN_GUARDS
  return n >= 1 ? n : DEFAULT_MIN_GUARDS
}

/** A printed detachment paired with its 1-based position in the FULL
 *  (unscoped) detachment list, so a body page's heading can match the cover
 *  index's numbering even when the pack is scoped.
 *
 *  Carried as a value here rather than recovered downstream with
 *  `indexOf(detachment)`: an identity lookup silently breaks the moment a
 *  caller clones or serialises a row (a `.map(d => ({...d}))` enrichment
 *  step, a cache round-trip, `structuredClone`) — `indexOf` returns -1, and a
 *  body page would print "0. SiteName" on a printed compliance document with
 *  no exception and no failing test. */
export interface PackEntry<T> {
  rank: number
  detachment: T
}

/** Split into the sites that get a page-run and the sites that appear on the
 *  cover index only. Input order is preserved in both halves (the caller has
 *  already ranked them), and the two halves always reconstitute the input —
 *  nothing is ever discarded. `listedOnly` carries no rank because nothing
 *  downstream needs to number a site that has no page. */
export function splitPackDetachments<T extends { counts: { guards: number } }>(
  detachments: readonly T[],
  minGuards: number,
): { printed: PackEntry<T>[]; listedOnly: T[] } {
  const printed: PackEntry<T>[] = []
  const listedOnly: T[] = []
  detachments.forEach((d, i) => {
    if (d.counts.guards >= minGuards) {
      printed.push({ rank: i + 1, detachment: d })
    } else {
      listedOnly.push(d)
    }
  })
  return { printed, listedOnly }
}

/** The cover's scope sentence, or null when unscoped. A scoped pack must be
 *  impossible to mistake for the full picture — same discipline as
 *  `docTypesScopeLabel` applies to `?types=`. */
export function packScopeLine(
  printedCount: number,
  totalCount: number,
  minGuards: number,
): string | null {
  if (minGuards <= DEFAULT_MIN_GUARDS) return null
  const remainder = totalCount - printedCount
  const tail =
    remainder === 1
      ? 'The other 1 is listed below with its count and can be printed on its own.'
      : `The other ${remainder} are listed below with their counts and can each be printed on their own.`
  return (
    `Scoped to sites with ${minGuards} or more guards to chase — ` +
    `${printedCount} of ${totalCount} sites printed. ` +
    tail
  )
}

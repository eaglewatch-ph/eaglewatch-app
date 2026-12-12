// Pure presentational helpers for the detachment command drawer.
// (Kept separate from the 'use server' loader so they're unit-testable and
//  client-importable — mirrors panel-data-helpers.ts beside panel-data.ts.)
import type { CoverageEntry } from '@/lib/detachments/coverage'
import type { MddbdoState } from '@/lib/demand/mddbdo'

export type ManhourDeltaDisplay = {
  text: string
  tone: 'over' | 'under' | 'ontarget' | 'none'
  /** "+X hrs Augmentation (tenant-paid)" / "−X hrs Temporary reduction" —
   *  the SEPARATE labelled temporary-authorization line (owner decision
   *  2026-09-24). null when there is no active period OR the temporary
   *  figure is 0 (the common case — hide the line entirely). */
  temporaryLabel: string | null
}

// Format the current-period manhour deviation (actual − (billed + temporary),
// from getDetachmentManhourDeltaPeriod) into a drawer headline. Judged
// against permanent + temporary authorization — so the headline says "over /
// under authorized", never "billed": billed (permanent-only) is a different
// figure and this delta is not measured against it. Positive = over, negative
// = under, ~0 = on target, null = no batch/period.
export function formatManhourDelta(
  delta: { deltaHrs: number; temporaryHrs: number } | null,
): ManhourDeltaDisplay {
  if (delta === null) return { text: 'No active period', tone: 'none', temporaryLabel: null }
  const { deltaHrs, temporaryHrs } = delta
  const rounded = Math.round(deltaHrs)
  const temporaryLabel = temporaryHrs > 0.05
    ? `+${temporaryHrs.toFixed(1)} hrs Augmentation (tenant-paid)`
    : temporaryHrs < -0.05
      ? `${temporaryHrs.toFixed(1)} hrs Temporary reduction`
      : null
  if (rounded > 0) return { text: `${rounded} hrs over authorized`, tone: 'over', temporaryLabel }
  if (rounded < 0) return { text: `${Math.abs(rounded)} hrs under authorized`, tone: 'under', temporaryLabel }
  return { text: 'On target', tone: 'ontarget', temporaryLabel }
}

export type HeadcountFillDisplay = {
  text: string
  tone: 'ok' | 'short'
}

// Compare guards on duty (active roster) against authorized posts/day (IDOF
// total). With day-off rotation a healthy detachment carries MORE guards than
// posts, so a surplus is "on day-off" (ok); a shortfall is "lacking" (short);
// exactly equal is "fully manned" (ok).
export function formatHeadcountFill(onDutyCount: number, authorizedTotal: number): HeadcountFillDisplay {
  const surplus = onDutyCount - authorizedTotal
  const lead = `${onDutyCount} on duty`
  if (surplus > 0) return { text: `${lead} · ${surplus} on day-off`, tone: 'ok' }
  if (surplus < 0) return { text: `${lead} · ${Math.abs(surplus)} lacking`, tone: 'short' }
  return { text: `${lead} · fully manned`, tone: 'ok' }
}

// dsAug/nsAug = the SIGNED change IDOF temporary lines make to the permanent
// (regular) baseline (authorizedGdsBreakdown().temporary): positive =
// augmentation, negative = temporary reduction. Returns a short note for the
// headcount card, or null when there is neither (so the card stays clean for
// the common case).
export function formatAugmentationNote(dsAug: number, nsAug: number): string | null {
  const plus: string[] = []
  const minus: string[] = []
  if (dsAug > 0) plus.push(`${dsAug} DS`)
  else if (dsAug < 0) minus.push(`${-dsAug} DS`)
  if (nsAug > 0) plus.push(`${nsAug} NS`)
  else if (nsAug < 0) minus.push(`${-nsAug} NS`)
  const out: string[] = []
  if (plus.length) out.push(`incl. ${plus.join(' · ')} augmentation`)
  if (minus.length) out.push(`${minus.join(' · ')} temporarily reduced`)
  return out.length ? out.join('; ') : null
}

// MDDBDO box of the drawer: a main (or unlinked detachment) shows the pool's figure, R / (A + W/K) with the
// §4 inputs (R = the week's peak requirement, A = the cushion, W = today's permanent decreases, K = the MAIN's
// ratio). A pooled sub has none of its own: only the main's name, so the drawer says "Pooled with X".
export type DrawerMddbdo =
  | { value: number | null; state: MddbdoState; k: number | null; R: number; A: number; W: number }
  | { pooledWith: string }

export function drawerMddbdoFrom(entry: CoverageEntry): DrawerMddbdo {
  if (entry.kind === 'pooled') return { pooledWith: entry.mainName }
  const f = entry.relievers
  if (!f) throw new Error('drawerMddbdoFrom needs an entry read with withRelievers')
  return { value: f.mddbdo, state: f.mddbdoState, k: f.k, R: f.requiredRegularWeek, A: f.cushion, W: f.todayRed }
}

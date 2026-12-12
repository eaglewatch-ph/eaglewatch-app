// Pure formatters for the Duty Detail Order. No I/O — unit-tested.

/** A guard-movement AO control number is `YY-MM-DD-SEQ` (e.g. 24-04-15-1).
 *  The DDO number is the same value in `YYYY-MM-DD-NN` form (2024-04-15-01).
 *  Falls back to `${effectiveDate}-01` when the control number is absent or
 *  not in the expected 4-part shape. */
export function ddoNumberFromControlNo(controlNo: string, effectiveDate: string): string {
  const parts = (controlNo || '').split('-')
  if (parts.length === 4 && /^\d{2}$/.test(parts[0]) && /^\d+$/.test(parts[3])) {
    const [yy, mm, dd, seq] = parts
    return `20${yy}-${mm}-${dd}-${seq.padStart(2, '0')}`
  }
  return `${effectiveDate}-01`
}

/** The calendar month containing `effectiveDate` (YYYY-MM-DD). Dates are
 *  anchored to noon UTC so the calendar day is stable across time zones
 *  (CLAUDE.md invariant #5). */
export function ddoInclusiveDates(effectiveDate: string): { start: string; end: string; label: string } {
  const d = new Date(effectiveDate + 'T12:00:00Z')
  const y = d.getUTCFullYear()
  const m = d.getUTCMonth()
  const first = new Date(Date.UTC(y, m, 1, 12))
  const last = new Date(Date.UTC(y, m + 1, 0, 12)) // day 0 of next month = last day of this one
  const iso = (dt: Date) => dt.toISOString().slice(0, 10)
  const fmt = (dt: Date) =>
    dt.toLocaleDateString('en-US', { month: 'long', day: '2-digit', year: 'numeric', timeZone: 'UTC' })
  return { start: iso(first), end: iso(last), label: `${fmt(first)} to ${fmt(last)}` }
}

/** "12 hours" / "24 hours". */
export function ddoShiftLabel(hours: number): string {
  return `${hours} hours`
}

/** Split a roster into print pages of at most `perPage` rows (default 33/page,
 *  matching the agency's existing Word DDO). */
export function chunkGuardsForDdo<T>(rows: T[], perPage = 33): T[][] {
  const out: T[][] = []
  for (let i = 0; i < rows.length; i += perPage) out.push(rows.slice(i, i + perPage))
  return out
}

/** DDO No. for the bulk record: `{issuedDate}-{seq}` where seq = existing count + 1
 *  (mirrors the AO control-number daily sequence in createAOLikeMovement). */
export function ddoSeqNo(issuedDate: string, existingCount: number): string {
  return `${issuedDate}-${existingCount + 1}`
}

/** True when `today` (YYYY-MM-DD) falls inside the inclusive [start, end] window.
 *  String comparison is correct for zero-padded ISO dates. */
export function ddoCoversToday(periodStart: string, periodEnd: string, today: string): boolean {
  return today >= periodStart && today <= periodEnd
}

/** Map a `YYYY-MM` filing month to its calendar-month period. Anchors mid-month
 *  (noon UTC) so the boundary is timezone-stable, then reuses ddoInclusiveDates. */
export function monthToPeriod(month: string): { start: string; end: string; label: string } {
  return ddoInclusiveDates(`${month}-15`)
}

/** Sort rank for a DDO roster designation (lower = higher on the page).
 *  Check order: Detachment Commander family (0 or 1) → Supervisor family
 *  (2 or 3) → OIC/Officer-in-Charge (4) → everything else incl. Guard (99).
 *  Within the DC branch, "assistant" sub-check gives rank 1; within the
 *  supervisor branch, "reliever" sub-check gives rank 3. */
export function ddoDesignationRank(designation: string | null | undefined): number {
  const d = (designation ?? '').toLowerCase()
  if (d.includes('detachment commander')) return d.includes('assistant') ? 1 : 0
  if (d.includes('supervisor')) return d.includes('reliever') ? 3 : 2
  if (d.includes('oic') || d.includes('officer-in-charge') || d.includes('officer in charge')) return 4
  return 99
}

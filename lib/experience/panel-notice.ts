// The Experience page's secondary reads each degrade on their own (a panel loses its data, the page stays up).
// This names the ones that came back with an error, so the reader is told which panels are incomplete.

/** true = that read came back with a database error. */
export type SecondaryReadErrors = {
  /** Only counts when the 6-month comparison is on. */
  snapshot: boolean
  awardRows: boolean
  cohorts: boolean
  undatedPrior: boolean
  outsideCount: boolean
  stockSeries: boolean
}

/** Plain-word names of the panels whose read errored, in page order. */
export function missingPanels(errors: SecondaryReadErrors, comparing: boolean): string[] {
  const out: string[] = []
  if (comparing && errors.snapshot) out.push('the 6-month comparison')
  if (errors.stockSeries) out.push('the 12-month sparklines')
  if (errors.cohorts) out.push('the retention chart')
  if (errors.undatedPrior) out.push('the undated-stint note')
  if (errors.outsideCount) out.push('the outside-experience count')
  if (errors.awardRows) out.push('the award count')
  return out
}

/** The one notice line, or null when every panel loaded. */
export function missingPanelsNotice(errors: SecondaryReadErrors, comparing: boolean): string | null {
  const names = missingPanels(errors, comparing)
  if (names.length === 0) return null
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
  return `Some panels couldn't load: ${list} may be missing or incomplete. The rest of the page is unaffected.`
}

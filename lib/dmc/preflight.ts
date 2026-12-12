export type PreflightFacts = {
  periodClosed: boolean
  openSoundoffCount: number
  manualEditCount: number
  unresolvedViolationCount: number
  beyondTwelveCount: number
  hasSignatory: boolean
  hasPortalEmail: boolean
}

export type PreflightItem = { code: string; message: string }

export type PreflightResult = {
  blocking: PreflightItem[]
  warnings: PreflightItem[]
  digitalBlocking: PreflightItem[]
  canGenerate: boolean
  canSendDigital: boolean
}

export function computePreflight(f: PreflightFacts): PreflightResult {
  const blocking: PreflightItem[] = []
  const warnings: PreflightItem[] = []
  const digitalBlocking: PreflightItem[] = []

  if (!f.periodClosed) blocking.push({ code: 'period_open', message: 'Payroll period is not closed yet.' })

  if (f.openSoundoffCount > 0)
    warnings.push({ code: 'open_soundoffs', message: `${f.openSoundoffCount} unpaired/open sound-off session(s) in this period.` })
  if (f.manualEditCount > 0)
    warnings.push({ code: 'manual_edits', message: `${f.manualEditCount} DTR cell(s) manually edited with no underlying sound-off.` })
  if (f.unresolvedViolationCount > 0)
    warnings.push({ code: 'unresolved_violations', message: `${f.unresolvedViolationCount} unresolved biometric violation(s) for guards here.` })
  if (f.beyondTwelveCount > 0)
    warnings.push({ code: 'beyond_twelve', message: `${f.beyondTwelveCount} guard-day(s) exceed 12h — a beyond-12h supplement will be produced.` })

  if (!f.hasSignatory) digitalBlocking.push({ code: 'no_signatory', message: 'No signatory resolvable (detachment or client).' })
  if (!f.hasPortalEmail) digitalBlocking.push({ code: 'no_portal_email', message: 'Client has no DMC portal email set.' })

  return {
    blocking, warnings, digitalBlocking,
    canGenerate: blocking.length === 0,
    canSendDigital: digitalBlocking.length === 0,
  }
}

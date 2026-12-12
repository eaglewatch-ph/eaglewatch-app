// lib/detachment-health/pill-variant.ts
//
// Pure rule mapping a detachment's KPI snapshot to a colored health pill PLUS
// a per-KPI status map (so the card can highlight the specific off-target cell).
// A null KPI = "no data" — not counted, not colored (neither healthy nor issue).

export type HealthKpiSnapshot = {
  // null = no data available (e.g. detachment has no DTR rows) → shown gray.
  presentOverAuthorizedPct: number | null   // 0..100
  manhourDeltaHrs: number | null            // signed hrs; abs() drives severity
  openGuardRequests: number                 // always available (not time-record)
}

export type HealthPillVariant = 'green' | 'amber' | 'red'
export type KpiStatus = 'ok' | 'amber' | 'red' | 'nodata'

export type HealthPillResult = {
  variant: HealthPillVariant
  issueCount: number
  statuses: {
    present: KpiStatus
    manhour: KpiStatus
    openGRs: KpiStatus
  }
}

export function healthPillVariant(s: HealthKpiSnapshot): HealthPillResult {
  let issueCount = 0
  let worst: HealthPillVariant = 'green'
  const bump = (v: 'amber' | 'red') => {
    issueCount += 1
    if (v === 'red') worst = 'red'
    else if (worst !== 'red') worst = 'amber'
  }

  // Present / Authorized (null → no data)
  let present: KpiStatus
  if (s.presentOverAuthorizedPct === null) present = 'nodata'
  else if (s.presentOverAuthorizedPct < 80) { present = 'red'; bump('red') }
  else if (s.presentOverAuthorizedPct < 90) { present = 'amber'; bump('amber') }
  else present = 'ok'

  // Manhour delta — ABSOLUTE deviation (over OR under budget is an issue).
  let manhour: KpiStatus
  if (s.manhourDeltaHrs === null) manhour = 'nodata'
  else if (Math.abs(s.manhourDeltaHrs) > 10) { manhour = 'red'; bump('red') }
  else if (Math.abs(s.manhourDeltaHrs) > 5) { manhour = 'amber'; bump('amber') }
  else manhour = 'ok'

  // Open guard requests (always available)
  let openGRs: KpiStatus
  if (s.openGuardRequests > 5) { openGRs = 'red'; bump('red') }
  else if (s.openGuardRequests >= 3) { openGRs = 'amber'; bump('amber') }
  else openGRs = 'ok'

  return { variant: worst, issueCount, statuses: { present, manhour, openGRs } }
}

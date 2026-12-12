// Pure builder for the "At a glance" health group: which KPI tiles exist and what they say.
// Time-record KPIs (present, sound-off, DTR confirm, manhour delta) are DROPPED — not shown as
// "No data" tiles — when the site has no DTR rows in the last 30 days (it does not do digital
// timekeeping); the card then prints one explanatory line instead.
export type GlanceStatus = 'ok' | 'amber' | 'red' | 'nodata'

export interface GlanceCell {
  key: string
  label: string
  value: string
  sub?: string
  status: GlanceStatus
  href: string
}

export interface HealthCellsInput {
  detachmentId: string
  hasTimeData: boolean
  presentToday: number
  authorizedTotal: number
  /** null = nobody required today (a temporary reduction took the requirement to zero). */
  presentOverAuthPct: number | null
  soundoffPct: number | null
  confirmPct: number
  manhourDeltaHrs: number
  temporaryLabel: string | null
  openGRsCount: number
  statuses: { present: GlanceStatus; manhour: GlanceStatus; openGRs: GlanceStatus }
  arrivalOverdueToday: number | null
  arrivalCompliance: { missedPct: number; chronicGuardCount: number } | null
}

export function buildHealthCells(i: HealthCellsInput): { cells: GlanceCell[]; timeRecordsHidden: boolean } {
  const cells: GlanceCell[] = []
  const dmc = `/dashboard/supervisors-portal/dmc?det=${i.detachmentId}`

  if (i.hasTimeData) {
    cells.push({
      key: 'present', label: 'Present today',
      value: `${i.presentToday}/${i.authorizedTotal}`,
      sub: i.presentOverAuthPct == null ? 'none required today (temporary reduction)' : `${i.presentOverAuthPct}% fill`,
      status: i.statuses.present, href: '#fill-rate',
    })
    if (i.soundoffPct != null) {
      cells.push({ key: 'soundoff', label: 'Sound-off 7d', value: `${i.soundoffPct}%`, status: 'ok', href: dmc })
    }
    cells.push({ key: 'dtr-confirm', label: 'DTR confirm', value: `${i.confirmPct}%`, sub: 'this period', status: 'ok', href: dmc })
    cells.push({
      key: 'manhour', label: 'Manhour Δ',
      value: `${i.manhourDeltaHrs.toFixed(1)}h`, sub: i.temporaryLabel ?? 'this period',
      status: i.statuses.manhour,
      href: `/dashboard/admin/deployment/manpower-deviation?detachment=${i.detachmentId}`,
    })
  }

  cells.push({
    key: 'open-grs', label: 'Open GRs', value: String(i.openGRsCount), sub: 'pending/flagged',
    status: i.statuses.openGRs, href: `/dashboard/admin/deployment/guard-request?det=${i.detachmentId}`,
  })

  if (i.arrivalOverdueToday !== null) {
    cells.push({
      key: 'arrival-overdue', label: 'Arrival overdue', value: String(i.arrivalOverdueToday), sub: 'today',
      status: i.arrivalOverdueToday > 0 ? 'red' : 'ok',
      href: `/dashboard/admin/deployment/arrival-soundoffs?detachment=${i.detachmentId}&status=overdue`,
    })
  }
  if (i.arrivalCompliance !== null) {
    const { missedPct, chronicGuardCount } = i.arrivalCompliance
    cells.push({
      key: 'arrival-compliance', label: 'Arrival compliance', value: `${missedPct}% missed`,
      sub: `${chronicGuardCount} chronic`,
      status: missedPct >= 30 ? 'red' : missedPct >= 10 ? 'amber' : 'ok',
      href: '/dashboard/admin/deployment/arrival-soundoffs/compliance',
    })
  }
  return { cells, timeRecordsHidden: !i.hasTimeData }
}

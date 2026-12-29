// Pure builder for the supervisors' morning summary: what each login has to check today, across all their sites.
import type { SummarySection } from './sections'

export type SectionKey =
  | 'missed_dar' | 'files_expired' | 'missed_rounds' | 'accessibility' | 'refreshers'
  | 'training_stuck' | 'files_expiring' | 'fatigue' | 'dar_today'

/** `count` per site; `dates` (missed DAR only) are the PHT work dates still unfiled. */
export type SiteCounts = Partial<Record<SectionKey, Map<string, { count: number; dates?: string[] }>>>

export type Recipient = {
  userId: string
  /** Every site of this login (primary + active coverage). */
  sites: string[]
  /** Primary sites only: what the expiring-files page shows them. */
  ownSites: string[]
  /** Sections left out: kind disabled, or switched off by this person. */
  muted: Set<SectionKey>
}

export type SummaryRow = {
  recipient_user_id: string
  detachment_id: string | null
  title: string
  body: string
  payload: { sections: SummarySection[] }
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

const LABELS: Record<SectionKey, (n: number) => string> = {
  missed_dar: (n) => `${n} missed daily ${plural(n, 'report', 'reports')}`,
  files_expired: (n) => `${n} ${plural(n, 'person', 'people')} with an expired 201 file`,
  missed_rounds: (n) => `${n} missed inspection ${plural(n, 'round', 'rounds')}`,
  accessibility: (n) => `${n} ${plural(n, 'guard', 'guards')} with an overdue accessibility report`,
  refreshers: (n) => `${n} training ${plural(n, 'refresher', 'refreshers')} overdue or due soon`,
  training_stuck: (n) => `${n} ${plural(n, 'guard', 'guards')} stuck in training`,
  files_expiring: (n) => `${n} ${plural(n, 'person', 'people')} with a 201 file expiring in 30 days`,
  fatigue: (n) => `${n} ${plural(n, 'guard', 'guards')} on a long run without a rest day`,
  dar_today: () => 'File today\u2019s daily report',
}

// Expired and missed first; the reminder last (it never makes a notice by itself).
const ORDER: SectionKey[] = ['missed_dar', 'files_expired', 'missed_rounds', 'accessibility', 'refreshers', 'training_stuck', 'files_expiring', 'fatigue', 'dar_today']

const PORTAL = '/dashboard/supervisors-portal'
const shortDay = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric' })

function hrefFor(key: SectionKey, sites: string[], ownSites: string[], latest: string | null): string {
  const one = sites.length === 1 ? sites[0] : null
  const q = one ? `?det=${one}` : ''
  switch (key) {
    case 'files_expired':
    case 'files_expiring':
      // ?dets pins the page to the same sites the count was made over (an admin who also supervises lands on a pick prompt without it).
      return `${PORTAL}/expiring-files?tab=${key === 'files_expired' ? 'expired' : 'expiring'}&dets=${ownSites.join(',')}`
    case 'missed_dar':
      return one && latest ? `${PORTAL}/daily-reports/${latest}/dar?det=${one}` : `${PORTAL}/daily-reports`
    case 'dar_today':
      return `${PORTAL}/daily-reports${q}`
    case 'missed_rounds':
      return `${PORTAL}/inspections${q}`
    case 'training_stuck':
    case 'refreshers':
      return `${PORTAL}/training`
    default:
      return `${PORTAL}/roster${q}`
  }
}

export function buildSummaries(recipients: Recipient[], counts: SiteCounts, siteNames: Map<string, string>): SummaryRow[] {
  const rows: SummaryRow[] = []
  for (const r of recipients) {
    const sections: SummarySection[] = []
    for (const key of ORDER) {
      if (r.muted.has(key)) continue
      if (key === 'dar_today' && sections.length === 0) continue
      const scope = key === 'files_expired' || key === 'files_expiring' ? r.ownSites : r.sites
      const hit = scope.filter((s) => (counts[key]?.get(s)?.count ?? 0) > 0)
      if (hit.length === 0) continue
      const count = hit.reduce((n, s) => n + counts[key]!.get(s)!.count, 0)
      const dates = [...new Set(hit.flatMap((s) => counts[key]!.get(s)!.dates ?? []))].sort()
      let label = LABELS[key](count)
      if (dates.length > 0) label += ` (${dates.map(shortDay).join(', ')})`
      if (r.sites.length > 1) {
        const names = hit.map((s) => siteNames.get(s) ?? 'a site').sort((a, b) => a.localeCompare(b))
        label += ` \u2014 ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`
      }
      sections.push({ key, label, count, href: hrefFor(key, hit, r.ownSites, dates[dates.length - 1] ?? null) })
    }
    if (sections.length === 0) continue
    const things = sections.filter((s) => s.key !== 'dar_today').length
    rows.push({
      recipient_user_id: r.userId,
      detachment_id: r.sites.length === 1 ? r.sites[0] : null,
      title: `Today at your sites: ${things} ${plural(things, 'thing', 'things')} to check`,
      body: sections.map((s) => s.label).join('\n'),
      payload: { sections },
    })
  }
  return rows
}

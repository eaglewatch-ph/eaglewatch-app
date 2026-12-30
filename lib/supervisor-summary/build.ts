// Pure builder for the supervisors' morning summary: what each login has to check today, across all their sites.
import type { SummarySection } from './sections'

export type SectionKey =
  | 'missed_dar' | 'files_expired' | 'missed_rounds' | 'accessibility' | 'refreshers'
  | 'training_stuck' | 'files_expiring' | 'fatigue' | 'dar_today'

/** `count` per site; `dates` (missed DAR only) are the PHT work dates still unfiled; `people` (fatigue and accessibility
 *  only) are the names behind the count. */
export type SiteCounts = Partial<Record<SectionKey, Map<string, { count: number; dates?: string[]; people?: string[] }>>>

export type Recipient = {
  userId: string
  /** Every site of this login (primary + active coverage). */
  sites: string[]
  /** Primary sites only: what every count but the two DAR lines is made over (the linked pages open these). */
  ownSites: string[]
  /** DAR coverage windows of the last 7 days, ended ones included: a missed date is owed by whoever covered THAT date. */
  covered?: { site: string; from: string; until: string }[]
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

const OWN_SITES_ONLY = new Set<SectionKey>(['files_expired', 'files_expiring', 'missed_rounds', 'accessibility', 'refreshers', 'training_stuck', 'fatigue'])

/** The missed dates this login answers for: every one at an own site, elsewhere only the dates it covered. */
function missedFor(r: Recipient, missed: SiteCounts['missed_dar']): NonNullable<SiteCounts['missed_dar']> {
  const out: NonNullable<SiteCounts['missed_dar']> = new Map()
  for (const [site, c] of missed ?? []) {
    const dates = (c.dates ?? []).filter((d) => r.ownSites.includes(site) || r.covered?.some((w) => w.site === site && w.from <= d && d <= w.until))
    if (dates.length > 0) out.set(site, { count: dates.length, dates })
  }
  return out
}

const PORTAL = '/dashboard/supervisors-portal'
const shortDay = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric' })

function hrefFor(key: SectionKey, sites: string[], ownSites: string[], latest: string | null, today: string): string {
  const one = sites.length === 1 ? sites[0] : null
  const q = one ? `?det=${one}` : ''
  switch (key) {
    case 'files_expired':
    case 'files_expiring':
      // ?dets pins the page to the same sites the count was made over (an admin who also supervises lands on a pick prompt without it).
      return `${PORTAL}/expiring-files?tab=${key === 'files_expired' ? 'expired' : 'expiring'}&dets=${ownSites.join(',')}`
    case 'missed_dar':
    case 'dar_today':
      // These lines are per site. The dated page honours coverage; the list page admits primary assignments only.
      return `${PORTAL}/daily-reports/${latest ?? today}/dar?det=${sites[0]}`
    case 'missed_rounds':
      return `${PORTAL}/inspections${q}`
    case 'training_stuck':
    case 'refreshers':
      return `${PORTAL}/training`
    default:
      return `${PORTAL}/roster${q}`
  }
}

export function buildSummaries(recipients: Recipient[], counts: SiteCounts, siteNames: Map<string, string>, today: string): SummaryRow[] {
  const rows: SummaryRow[] = []
  const nameOf = (site: string) => siteNames.get(site) ?? 'a site'
  for (const r of recipients) {
    const sections: SummarySection[] = []
    const missed = r.muted.has('missed_dar') ? new Map() : missedFor(r, counts.missed_dar)
    // Today's sites, plus one whose cover has ended but still has a date this login owes.
    const mine = [...new Set([...r.sites, ...missed.keys()])]
    for (const key of ORDER) {
      if (r.muted.has(key)) continue
      if (key === 'dar_today' && sections.length === 0) continue
      const bySite = key === 'missed_dar' ? missed : counts[key]
      const scope = key === 'missed_dar' ? mine : OWN_SITES_ONLY.has(key) ? r.ownSites : r.sites
      const hit = scope.filter((s) => (bySite?.get(s)?.count ?? 0) > 0)
      if (hit.length === 0) continue
      // A DAR link opens one site's report, so those two keys get a line per site, in site-name order.
      const lines = key === 'missed_dar' || key === 'dar_today' ? [...hit].sort((a, b) => nameOf(a).localeCompare(nameOf(b))).map((s) => [s]) : [hit]
      for (const group of lines) {
        const count = group.reduce((n, s) => n + bySite!.get(s)!.count, 0)
        const dates = [...new Set(group.flatMap((s) => bySite!.get(s)!.dates ?? []))].sort()
        let label = LABELS[key](count)
        if (dates.length > 0) label += ` (${dates.map(shortDay).join(', ')})`
        if (mine.length > 1) {
          const names = group.map(nameOf).sort((a, b) => a.localeCompare(b))
          label += ` \u2014 ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`
        }
        // Names come from the counted sites only, so never from outside the section's own scope.
        const people = group.flatMap((s) => (bySite!.get(s)!.people ?? []).map((name: string) => ({ name, site: nameOf(s) })))
          .sort((a, b) => a.name.localeCompare(b.name) || a.site.localeCompare(b.site))
          .map((p) => (mine.length > 1 ? `${p.name} (${p.site})` : p.name))
        sections.push({ key, label, count, href: hrefFor(key, group, r.ownSites, dates[dates.length - 1] ?? null, today), ...(people.length > 0 ? { people } : {}) })
      }
    }
    if (sections.length === 0) continue
    const things = sections.filter((s) => s.key !== 'dar_today').length
    rows.push({
      recipient_user_id: r.userId,
      detachment_id: mine.length === 1 ? mine[0] : null,
      title: `Today at your sites: ${things} ${plural(things, 'thing', 'things')} to check`,
      body: sections.map((s) => s.label).join('\n'),
      payload: { sections },
    })
  }
  return rows
}

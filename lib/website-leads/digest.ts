// lib/website-leads/digest.ts — pure leads-digest bucketing (spec §4).
// No IO. New/Won/Lost are window-scoped; Stale is absolute last-touch age.
import type { StatusHistoryEntry } from '@/lib/website-leads/types'

export type DigestRow = {
  id: string
  createdAt: string
  status: string
  statusHistory: StatusHistoryEntry[]
  label: string          // company / applicant name
  sub: string | null     // a one-line subtitle (contact, guards, position…)
}

export type DigestLine = {
  id: string; label: string; sub: string | null; status: string
  ageDays: number        // since createdAt
  idleDays: number       // since last touch (status_history latest .at else createdAt)
}

export type LeadDigest = {
  newLeads: DigestLine[]
  won: DigestLine[]
  lost: DigestLine[]
  stale: DigestLine[]
  openByStage: { status: string; count: number }[]
  isEmpty: boolean
}

export type DigestOpts = {
  since: Date
  now: Date
  staleDays: number
  positive: ReadonlySet<string>  // won / hired
  negative: ReadonlySet<string>  // lost / rejected
}

const DAY = 86400000

function lastTouchMs(r: DigestRow): number {
  let latest = new Date(r.createdAt).getTime()
  for (const h of r.statusHistory) {
    const t = new Date(h.at).getTime()
    if (!Number.isNaN(t) && t > latest) latest = t
  }
  return latest
}

function line(r: DigestRow, now: Date): DigestLine {
  return {
    id: r.id, label: r.label, sub: r.sub, status: r.status,
    ageDays: Math.floor((now.getTime() - new Date(r.createdAt).getTime()) / DAY),
    idleDays: Math.floor((now.getTime() - lastTouchMs(r)) / DAY),
  }
}

/** True when a status_history entry into `set` is dated within (since, now]. */
function transitionedInWindow(r: DigestRow, set: ReadonlySet<string>, since: Date, now: Date): boolean {
  return r.statusHistory.some((h) => {
    if (!set.has(h.to)) return false
    const t = new Date(h.at).getTime()
    return t > since.getTime() && t <= now.getTime()
  })
}

export function buildLeadDigest(rows: DigestRow[], opts: DigestOpts): LeadDigest {
  const { since, now, staleDays, positive, negative } = opts
  const terminal = new Set<string>([...positive, ...negative])
  const staleCutoff = now.getTime() - staleDays * DAY

  const newLeads: DigestLine[] = []
  const won: DigestLine[] = []
  const lost: DigestLine[] = []
  const stale: DigestLine[] = []
  const stageCounts = new Map<string, number>()

  for (const r of rows) {
    const createdMs = new Date(r.createdAt).getTime()
    if (createdMs > since.getTime() && createdMs <= now.getTime()) newLeads.push(line(r, now))
    if (transitionedInWindow(r, positive, since, now)) won.push(line(r, now))
    if (transitionedInWindow(r, negative, since, now)) lost.push(line(r, now))

    const isTerminal = terminal.has(r.status)
    if (!isTerminal) {
      stageCounts.set(r.status, (stageCounts.get(r.status) ?? 0) + 1)
      if (lastTouchMs(r) <= staleCutoff) stale.push(line(r, now))
    }
  }

  // Stable, readable ordering. New + stale are sorted oldest/idlest-first so the
  // longest-waiting lead (the one most at risk of going cold) reads at the top.
  newLeads.sort((a, b) => b.ageDays - a.ageDays)
  stale.sort((a, b) => b.idleDays - a.idleDays)
  const openByStage = [...stageCounts.entries()]
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count || a.status.localeCompare(b.status))

  return {
    newLeads, won, lost, stale, openByStage,
    isEmpty: newLeads.length === 0 && won.length === 0 && lost.length === 0 && stale.length === 0,
  }
}

// lib/idof/yearly-summary.ts
// Pure builder for the Command Center's Yearly Summary tab. No side effects.
import { entryHeadcount, type IdofCountGrid } from './history-row'

export type YearlyInput = {
  entryId: string
  detachmentId: string
  site: string
  client: string | null
  requestType: 'increase' | 'decrease' | string
  postType: 'permanent' | 'temporary' | string
  startDate: string
  grid: IdofCountGrid
}

export type YearlyRow = {
  entryId: string
  detachmentId: string
  site: string
  client: string | null
  heads: number
  date: string
  editHref: string
}

export type ClientRollup = { client: string; increases: number; decreases: number; net: number }

export type RunningPoint = { entryId: string; date: string; site: string; delta: number; cumulative: number }

export type YearlySummary = {
  year: number
  includeTemporary: boolean
  increases: YearlyRow[]
  decreases: YearlyRow[]
  totalIncrease: number
  totalDecrease: number
  netChange: number
  running: RunningPoint[]
  byClient: ClientRollup[]
}

function toRow(i: YearlyInput): YearlyRow {
  return {
    entryId: i.entryId,
    detachmentId: i.detachmentId,
    site: i.site,
    client: i.client,
    heads: entryHeadcount(i.grid),
    date: i.startDate,
    editHref: `/dashboard/admin/clients/detachments/${i.detachmentId}/idofs/${i.entryId}`,
  }
}

export function buildYearlySummary(
  entries: YearlyInput[],
  opts: { year: number; includeTemporary: boolean },
): YearlySummary {
  const inScope = entries.filter((e) => {
    if (Number(String(e.startDate).slice(0, 4)) !== opts.year) return false
    if (!opts.includeTemporary && e.postType === 'temporary') return false
    return true
  })

  const increases = inScope.filter((e) => e.requestType !== 'decrease').map(toRow)
  const decreases = inScope.filter((e) => e.requestType === 'decrease').map(toRow)

  const totalIncrease = increases.reduce((a, r) => a + r.heads, 0)
  const totalDecrease = decreases.reduce((a, r) => a + r.heads, 0)

  const chrono = [...inScope].sort((a, b) =>
    a.startDate === b.startDate ? a.entryId.localeCompare(b.entryId) : a.startDate.localeCompare(b.startDate),
  )
  let cumulative = 0
  const running: RunningPoint[] = chrono.map((e) => {
    const delta = (e.requestType === 'decrease' ? -1 : 1) * entryHeadcount(e.grid)
    cumulative += delta
    return { entryId: e.entryId, date: e.startDate, site: e.site, delta, cumulative }
  })

  const byClientMap = new Map<string, ClientRollup>()
  for (const e of inScope) {
    const key = e.client ?? '—'
    const cur = byClientMap.get(key) ?? { client: key, increases: 0, decreases: 0, net: 0 }
    const heads = entryHeadcount(e.grid)
    if (e.requestType === 'decrease') cur.decreases += heads
    else cur.increases += heads
    cur.net = cur.increases - cur.decreases
    byClientMap.set(key, cur)
  }
  const byClient = [...byClientMap.values()].sort(
    (a, b) => Math.abs(b.net) - Math.abs(a.net) || a.client.localeCompare(b.client),
  )

  return {
    year: opts.year,
    includeTemporary: opts.includeTemporary,
    increases,
    decreases,
    totalIncrease,
    totalDecrease,
    netChange: totalIncrease - totalDecrease,
    running,
    byClient,
  }
}

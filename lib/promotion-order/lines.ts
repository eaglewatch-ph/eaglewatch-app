// From today's assignments to the rows of an order: one stored row per person per site, merged only for printing. Client-safe.
import { positionRank } from '@/lib/allowance/types'
import { getPromotionOrderPosition, sortByPromotionOrder } from './format-pure'
import type { CanonicalAmount, FactLine, FactSite, OrderLine, OrderSite, PrintedLine } from './types'

/** The standard amount of one person for an order over these sites, on the day the caller chose. */
export type StandardFor = (orderSiteIds: string[], employeeId: string) => CanonicalAmount

export type BuiltSite = OrderSite & { detachmentId: string }

interface Entry { siteNo: number; line: FactLine }
/** The rows that print as one line. */
interface Group { label: string; name: string; amount: CanonicalAmount; source: OrderLine['source']; entries: Entry[] }

const sameRole = (entries: readonly Entry[]) =>
  entries.every(({ line: l }) => l.position === entries[0].line.position && l.shift === entries[0].line.shift && l.label === entries[0].line.label)

/** One person's rows on an order. Same position, shift and wording with at most one recorded amount = one line; else one line
 *  per site, and each different amount (or, with nothing recorded, the fallback) prints once: on the line of the highest position,
 *  then the first site. The fallback when nothing is recorded on any site of the order: for someone counted on a main detachment
 *  that is not on it, what is recorded on that main; else the standard. */
function personGroups(entries: Entry[], standard: () => CanonicalAmount): Group[] {
  const recorded = [...new Set(entries.map((e) => e.line.recorded).filter((a): a is string => a !== null))]
  // Stable sort: the earlier site stays first among equal positions.
  const ranked = [...entries].sort((a, b) => positionRank(a.line.position) - positionRank(b.line.position))
  const onMain = recorded.length === 0 ? ranked.find((e) => e.line.mainRecorded !== null)?.line.mainRecorded ?? null : null
  const fallback = recorded.length === 0 ? onMain ?? standard() : null
  const fallbackSource: OrderLine['source'] = onMain !== null ? 'recorded' : fallback === null ? 'none' : 'standard'
  const group = (rows: Entry[], amount: CanonicalAmount, source: OrderLine['source']): Group =>
    ({ label: rows[0].line.label, name: rows[0].line.name, amount, source, entries: rows })

  if (sameRole(entries) && recorded.length <= 1) {
    if (recorded.length === 1) return [group(entries, recorded[0], 'recorded')]
    return [group(entries, fallback, fallbackSource)]
  }
  return entries.map((e) => {
    const own = e.line.recorded
    if (own !== null && e === ranked.find((r) => r.line.recorded === own)) return group([e], own, 'recorded')
    if (e === ranked[0] && fallback !== null) return group([e], fallback, fallbackSource)
    return group([e], null, 'none')
  })
}

/** `sites` in the order's own site order. */
export function buildOrderLines(sites: readonly FactSite[], standardFor: StandardFor): { sites: BuiltSite[]; printed: PrintedLine[] } {
  const siteIds = sites.map((s) => s.id)
  const people = new Map<string, Entry[]>()
  sites.forEach((site, siteNo) => {
    for (const line of site.lines) {
      const entries = people.get(line.employeeId)
      if (entries) entries.push({ siteNo, line })
      else people.set(line.employeeId, [{ siteNo, line }])
    }
  })
  const groups = [...people].flatMap(([employeeId, entries]) => personGroups(entries, () => standardFor(siteIds, employeeId)))

  const rows: OrderLine[][] = sites.map(() => [])
  sortByPromotionOrder(groups).forEach((group, index) => {
    for (const { siteNo, line } of group.entries) {
      rows[siteNo].push({
        printNo: index + 1, employeeId: line.employeeId, name: line.name, position: line.position, shift: line.shift, label: line.label,
        supervisorSince: line.supervisorSince, positionSince: line.positionSince, client: line.client, agency: line.agency,
        amount: group.amount, source: group.source,
      })
    }
  })
  const built = sites.map((s, i): BuiltSite => ({ detachmentId: s.id, name: s.name, location: s.location, lines: rows[i] }))
  return { sites: built, printed: printedLinesOf(built) }
}

const earliest = (dates: readonly (string | null)[]): string | null => dates.filter((d): d is string => !!d).sort()[0] ?? null

/** The printed lines of an order from its stored rows alone, so a saved order prints as it was saved. */
export function printedLinesOf(sites: readonly OrderSite[]): PrintedLine[] {
  const byNo = new Map<number, { line: OrderLine; siteName: string }[]>()
  for (const site of sites) {
    for (const line of site.lines) {
      const rows = byNo.get(line.printNo)
      if (rows) rows.push({ line, siteName: site.name })
      else byNo.set(line.printNo, [{ line, siteName: site.name }])
    }
  }
  const person = (l: OrderLine) => l.employeeId ?? `name:${l.name}`
  const linesPerPerson = new Map<string, number>()
  for (const rows of byNo.values()) {
    const key = person(rows[0].line)
    linesPerPerson.set(key, (linesPerPerson.get(key) ?? 0) + 1)
  }
  return [...byNo].sort(([a], [b]) => a - b).map(([printNo, rows]): PrintedLine => {
    const first = rows[0].line
    const priced = rows.find((r) => r.line.amount !== null)?.line ?? first
    return {
      printNo,
      employeeId: first.employeeId,
      name: first.name,
      siteName: (linesPerPerson.get(person(first)) ?? 0) > 1 ? rows[0].siteName : null,
      label: first.label ?? getPromotionOrderPosition(first.position),
      supervisorSince: rows.find((r) => r.line.supervisorSince)?.line.supervisorSince ?? null,
      positionSince: earliest(rows.map((r) => r.line.positionSince)),
      amount: priced.amount,
      source: priced.source,
    }
  })
}

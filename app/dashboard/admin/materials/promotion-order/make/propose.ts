// Which of the ticked detachments go on one order to begin with. Pure.
import type { PickSite } from '../_save/load-sites'

/** Those of one last order together; a sub that was on none goes with its main; each other one on its own. */
export function proposeGroups(sites: readonly PickSite[]): string[][] {
  const byId = new Map(sites.map((s) => [s.id, s]))
  const keyOf = (site: PickSite): string => {
    if (site.lastOrderId) return site.lastOrderId
    const main = site.mainId ? byId.get(site.mainId) : undefined
    return main ? keyOf(main) : site.id
  }
  const groups = new Map<string, string[]>()
  for (const site of sites) groups.set(keyOf(site), [...(groups.get(keyOf(site)) ?? []), site.id])
  return [...groups.values()]
}

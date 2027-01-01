// The commander of a detachment, and the other detachments under the same one (server; siteCommander and commanderSites are pure).
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { isLiveDetachment } from '@/lib/detachments/pools'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { formatRosterName } from './format-pure'
import type { FactLine, FactSite, SiteCommander } from './types'

const DC = 'Detachment Commander'

/** The Detachment Commander(s) among a site's lines. Of several, the first by name, then id, stands for the site. */
export function siteCommander(lines: readonly Pick<FactLine, 'employeeId' | 'name' | 'position'>[]): SiteCommander {
  const all = [...new Map(lines.filter((l) => l.position === DC).map((l) => [l.employeeId, { employeeId: l.employeeId, name: l.name }])).values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.employeeId.localeCompare(b.employeeId))
  if (all.length === 0) return { kind: 'none' }
  return all.length === 1 ? { kind: 'one', ...all[0] } : { kind: 'several', ...all[0], all }
}

type CommandSite = Pick<FactSite, 'id' | 'name' | 'mainId' | 'commander'>

/** A site's commander; a sub without its own is under its main's. */
export function effectiveCommander(sites: readonly CommandSite[], site: CommandSite): SiteCommander {
  if (site.commander.kind !== 'none' || !site.mainId) return site.commander
  return sites.find((s) => s.id === site.mainId)?.commander ?? site.commander
}

/** The other sites under the commander of `siteId`, by name. `facts.sites` must hold every site that could be one. */
export function commanderSites(facts: { sites: readonly CommandSite[] }, siteId: string): { id: string; name: string }[] {
  const site = facts.sites.find((s) => s.id === siteId)
  const own = site ? effectiveCommander(facts.sites, site) : null
  if (!own || own.kind === 'none') return []
  return facts.sites
    .filter((s) => {
      if (s.id === siteId) return false
      const theirs = effectiveCommander(facts.sites, s)
      return theirs.kind !== 'none' && theirs.employeeId === own.employeeId
    })
    .map((s) => ({ id: s.id, name: s.name }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

type Person = { full_name: string | null; first_name: string | null; last_name: string | null; status: string | null }
type DcRow = { detachment_id: string; employee_id: string; employees: Person | null }
type DetRow = { id: string; name: string; status: string; end_date: string | null; parent_detachment_id: string | null }

const DET_COLUMNS = 'id, name, status, end_date, parent_detachment_id'
const DC_COLUMNS = 'id, detachment_id, employee_id, employees!inner(full_name, first_name, last_name, status)'

/** commanderSites for one detachment, read from the database. Throws when a read does not answer. */
export async function getCommanderSites(detachmentId: string): Promise<{ commander: SiteCommander; sites: { id: string; name: string }[] }> {
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  const db = supabase as any
  const detachments = (column: 'id' | 'parent_detachment_id', ids: string[]) =>
    selectAllInChunks<DetRow>(ids, (chunk) => db.from('detachments').select(DET_COLUMNS).in(column, chunk))
  const commanderRows = async (column: 'detachment_id' | 'employee_id', ids: string[]) =>
    (await selectAllInChunks<DcRow>(ids, (chunk) => db.from('detachment_supervisors').select(DC_COLUMNS).eq('position', DC).in(column, chunk)))
      .filter((r) => !isPermanentOutStatus(r.employees?.status))

  const [self] = await detachments('id', [detachmentId])
  if (!self) return { commander: { kind: 'none' }, sites: [] }
  const parentId = isLiveDetachment(self, today) ? self.parent_detachment_id : null
  const parent = parentId ? (await detachments('id', [parentId]))[0] : undefined
  const mainId = parent && isLiveDetachment(parent, today) ? parent.id : null

  const here = await commanderRows('detachment_id', mainId ? [detachmentId, mainId] : [detachmentId])
  const commanderOf = (rows: readonly DcRow[], id: string) => siteCommander(rows.filter((r) => r.detachment_id === id)
    .map((r) => ({ employeeId: r.employee_id, name: formatRosterName(r.employees ?? {}) || '—', position: DC })))
  const ownCommander = commanderOf(here, detachmentId)
  const effective = ownCommander.kind !== 'none' || !mainId ? ownCommander : commanderOf(here, mainId)
  if (effective.kind === 'none') return { commander: effective, sites: [] }

  // Every site that could be under the same person: theirs, and the subs of theirs.
  const theirs = [...new Set((await commanderRows('employee_id', [effective.employeeId])).map((r) => r.detachment_id))]
  const [mains, subs] = await Promise.all([detachments('id', theirs), detachments('parent_detachment_id', theirs)])
  const candidates = new Map([self, ...(parent ? [parent] : []), ...mains, ...subs].map((d) => [d.id, d]))
  const rows = await commanderRows('detachment_id', [...candidates.keys()])
  const sites = [...candidates.values()]
    .filter((d) => d.id === detachmentId || (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(d.status))
    .map((d): CommandSite => {
      const main = d.parent_detachment_id ? candidates.get(d.parent_detachment_id) : undefined
      const live = isLiveDetachment(d, today) && !!main && isLiveDetachment(main, today)
      return { id: d.id, name: d.name, mainId: live ? main.id : null, commander: commanderOf(rows, d.id) }
    })
  return { commander: effective, sites: commanderSites({ sites }, detachmentId) }
}

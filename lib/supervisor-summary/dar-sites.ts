// The one "has this site started filing" rule, on its own so a page can use it without pulling the sweeps into its render path.
import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

/* eslint-disable @typescript-eslint/no-explicit-any */

export type DarSite = { id: string; name: string; enabledAt: string | null; started: boolean; firstFiled: string | null }

const FILED = ['submitted', 'amended']

/** DAR-enabled operating sites. `started` = a submitted/amended DAR since it was switched on (dar_not_filed_digest_v2's never_filed rule);
 *  `firstFiled` = the earliest such work date, before which the site owed nothing. */
export async function loadDarSites(admin: any): Promise<DarSite[]> {
  // One read: each site with its earliest filing (the embed's limit is per site; a site with none stays in the list).
  const sites = await fetchAllRows<any>(() => admin.from('detachments').select('id, name, dar_enabled_at, dar_entries!detachment_id(work_date)')
    .eq('is_dar_enabled', true).in('status', ['operational', 'single_post']).in('dar_entries.draft_or_submitted', FILED)
    .order('work_date', { referencedTable: 'dar_entries' }).limit(1, { referencedTable: 'dar_entries' }))
  const first = new Map<string, string | null>(sites.map((d: any) => [d.id, d.dar_entries?.[0]?.work_date ?? null]))
  // The embed cannot apply each site's own switch-on date: only a site whose earliest filing predates it is asked again.
  const since = new Map<string, string>()
  for (const d of sites) {
    if (!d.dar_enabled_at) continue
    const day = new Date(d.dar_enabled_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })
    const earliest = first.get(d.id)
    if (earliest && earliest < day) since.set(d.id, day)
  }
  for (const id of since.keys()) first.set(id, null)
  const later = await selectAllInChunks<any>([...since.keys()], ([id]) => admin.from('dar_entries').select('detachment_id, work_date')
    .eq('detachment_id', id).in('draft_or_submitted', FILED).gte('work_date', since.get(id)).order('work_date'),
    { chunkSize: 1, concurrency: 5, maxRows: 1, tiebreak: null })
  for (const e of later) first.set(e.detachment_id, e.work_date)
  return sites.map((d: any) => {
    const firstFiled = first.get(d.id) ?? null
    return { id: d.id as string, name: d.name as string, enabledAt: d.dar_enabled_at ?? null, started: firstFiled !== null, firstFiled }
  })
}

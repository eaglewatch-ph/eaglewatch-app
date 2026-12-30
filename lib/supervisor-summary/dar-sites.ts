// The one "has this site started filing" rule, on its own so a page can use it without pulling the sweeps into its render path.
import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

/* eslint-disable @typescript-eslint/no-explicit-any */

export type DarSite = { id: string; name: string; enabledAt: string | null; started: boolean; firstFiled: string | null }

/** DAR-enabled operating sites. `started` = a submitted/amended DAR since it was switched on (dar_not_filed_digest_v2's never_filed rule);
 *  `firstFiled` = the earliest such work date, before which the site owed nothing. */
export async function loadDarSites(admin: any): Promise<DarSite[]> {
  const sites = await fetchAllRows<any>(() => admin.from('detachments').select('id, name, dar_enabled_at')
    .eq('is_dar_enabled', true).in('status', ['operational', 'single_post']))
  return Promise.all(sites.map(async (d: any) => {
    let q = admin.from('dar_entries').select('work_date').eq('detachment_id', d.id).in('draft_or_submitted', ['submitted', 'amended'])
    if (d.dar_enabled_at) q = q.gte('work_date', new Date(d.dar_enabled_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }))
    const { data, error } = await q.order('work_date').limit(1)
    if (error) throw new Error('daily report read failed')
    const firstFiled = (data?.[0]?.work_date as string | undefined) ?? null
    return { id: d.id as string, name: d.name as string, enabledAt: d.dar_enabled_at ?? null, started: firstFiled !== null, firstFiled }
  }))
}

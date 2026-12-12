import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
export type Opt = { id: string; name: string }
export type CiStatsOptions = {
  clients: Opt[]; areas: string[]; cities: string[]; regions: string[]; pcs: string[]
  sas: Opt[]; owners: Opt[]; resolvers: Opt[]; incidentTypes: { type: string; risk: string }[]; mcdoClientId: string | null
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any
export async function loadCiStatsOptions(supabase: Db, isAdmin: boolean): Promise<CiStatsOptions> {
  const [clientsRes, detRes, mcdoRes, saRes, ownerRes] = await Promise.all([
    supabase.from('clients').select('id, name').order('name'),
    // Same class as the SA read below: ~630 detachments today, under the cap, but
    // it is the same silent-truncation shape and costs nothing to page.
    fetchAllRows<{ city: string }>(
      () => supabase.from('detachments').select('id, city').not('city', 'is', null),
    ).then((data) => ({ data })),
    // Paged: the store table passes 1,000 rows (a bare select silently truncates the region / PC pickers).
    fetchAllRows<{ region: string | null; pc: string | null }>(
      () => supabase.from('mcdo_stores').select('region, pc'),
    ).then((data) => ({ data })),
    // 🚨 PAGED, not a bare select (Codex review 2026-09-11, finding 11).
    // PostgREST caps every response at 1,000 rows SERVER-SIDE and says nothing
    // about it, so once the viewer's visible incident population passes 1,000
    // this read silently truncated and an SA who only appears past the cut
    // vanished from the filter picker — while the aggregates, which are computed
    // in SQL, still counted their incidents. A filter that cannot name a cohort
    // the numbers include is the worst kind of disagreement: both halves look
    // internally consistent. 99 live incidents today, so this was latent, not
    // live. `id` is the default tiebreak and is unique here, which paging needs.
    fetchAllRows<{ sa_id: string; security_assistants: { full_name: string } | null }>(
      () => supabase.from('sa_critical_incidents').select('id, sa_id, security_assistants:employees!sa_id(full_name)').is('deleted_at', null),
    ).then((data) => ({ data })),
    isAdmin ? supabase.rpc('ci_assignable_users') : Promise.resolve({ data: [] }),
  ])
  const clients: Opt[] = (clientsRes.data ?? []) as Opt[]
  const mcdo = clients.find((c) => c.name === MCDO_CLIENT_NAME) ?? null
  const cities = Array.from(new Set(((detRes.data ?? []) as { city: string }[]).map((r) => r.city))).sort()
  const mrows = (mcdoRes.data ?? []) as { region: string | null; pc: string | null }[]
  const regions = Array.from(new Set(mrows.map((r) => r.region).filter((x): x is string => !!x))).sort()
  const pcs = Array.from(new Set(mrows.map((r) => r.pc).filter((x): x is string => !!x))).sort()
  const saMap = new Map<string, string>()
  for (const r of (saRes.data ?? []) as { sa_id: string; security_assistants: { full_name: string } | null }[]) if (r.sa_id && r.security_assistants?.full_name) saMap.set(r.sa_id, r.security_assistants.full_name)
  const sas = Array.from(saMap, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  const owners = ((ownerRes.data ?? []) as { id: string; name: string }[]).map((u) => ({ id: u.id, name: u.name }))
  const { INCIDENT_TYPES_BY_CATEGORY } = await import('@/types/reports')
  const incidentTypes = Object.entries(INCIDENT_TYPES_BY_CATEGORY).flatMap(([risk, list]) => list.map((t) => ({ type: t.label, risk })))
  return { clients, areas: ['NCR', 'Luzon', 'Visayas', 'Mindanao'], cities, regions, pcs, sas, owners, resolvers: owners, incidentTypes, mcdoClientId: mcdo?.id ?? null }
}

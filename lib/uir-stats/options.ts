import 'server-only'

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'

export type Opt = { id: string; name: string }
export type UirStatsOptions = {
  clients: Opt[]
  areas: string[]
  cities: string[]
  regions: string[]
  pcs: string[]
  sas: Opt[]
  reviewers: Opt[]          // admin only; [] for SAs
  incidentTypes: { type: string; risk: string }[]
  mcdoClientId: string | null
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

export async function loadUirStatsOptions(
  supabase: Db,
  access: { isAdmin: boolean; storeIds: string[]; detachmentIds: string[] },
): Promise<UirStatsOptions> {
  const [clientsRes, detRes, mcdoRes, saRes] = await Promise.all([
    supabase.from('clients').select('id, name').order('name'),
    supabase.from('detachments').select('city').not('city', 'is', null),
    // Paged: the store table passes 1,000 rows, and a truncated read would drop regions / PCs from the pickers.
    // A failed read rejects the load (page error boundary) instead of offering empty pickers.
    fetchAllRows<{ region: string | null; pc: string | null }>(
      () => supabase.from('mcdo_stores').select('region, pc'),
    ).then((data) => ({ data })),
    supabase.from('detachment_supervisors').select('employee_id, employees!employee_id(full_name)').eq('position', 'Security Assistant'),
  ])
  const clients: Opt[] = (clientsRes.data ?? []) as Opt[]
  const mcdo = clients.find((c) => c.name === MCDO_CLIENT_NAME) ?? null

  const cities = Array.from(new Set(((detRes.data ?? []) as { city: string }[]).map((r) => r.city))).sort()
  const mrows = (mcdoRes.data ?? []) as { region: string | null; pc: string | null }[]
  const regions = Array.from(new Set(mrows.map((r) => r.region).filter((x): x is string => !!x))).sort()
  const pcs = Array.from(new Set(mrows.map((r) => r.pc).filter((x): x is string => !!x))).sort()

  const saMap = new Map<string, string>()
  for (const r of (saRes.data ?? []) as { employee_id: string; employees: { full_name: string } | null }[]) {
    if (r.employee_id && r.employees?.full_name) saMap.set(r.employee_id, r.employees.full_name)
  }
  const sas = Array.from(saMap, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))

  // Incident types come from the picklist (types/reports.ts), not the data, so the
  // filter offers the full vocabulary grouped by code. Each entry is
  // { label, code }; the incident-type string is the label, code is a letter
  // abbreviation (not the type name).
  const { INCIDENT_TYPES_BY_CATEGORY } = await import('@/types/reports')
  const incidentTypes = Object.entries(INCIDENT_TYPES_BY_CATEGORY).flatMap(([risk, list]) =>
    list.map((t) => ({ type: t.label, risk })),
  )

  let reviewers: Opt[] = []
  if (access.isAdmin) {
    const { data } = await supabase.rpc('uir_stats_reviewers')
    reviewers = ((data ?? []) as Opt[]).sort((a, b) => a.name.localeCompare(b.name))
  }
  return { clients, areas: ['NCR', 'Luzon', 'Visayas', 'Mindanao'], cities, regions, pcs, sas, reviewers, incidentTypes, mcdoClientId: mcdo?.id ?? null }
}

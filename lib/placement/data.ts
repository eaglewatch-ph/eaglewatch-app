import 'server-only'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { resolveScreeningCriteria } from '@/lib/screening/resolve'
import type { RawScreeningCriteria } from '@/lib/screening/types'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { loadClientRequirements } from '@/lib/client-requirements/load'
import { effectiveMinYears } from '@/lib/client-requirements/resolve'
import { computeClusterNeeds } from './cluster-needs'
import type { PlacementSite } from './types'


interface DetRow {
  id: string
  name: string
  client_id: string | null
  city: string | null
  area: string | null
  address_1: string | null
  address_2: string | null
  latitude: number | null
  longitude: number | null
  reliever_ratio: string | null
  md_bdo_pattern: string | null
  contact_name: string | null
  contact_number: string | null
  min_years_experience: number | null
  clients: { name: string | null } | null
}

function composeAddress(r: { address_1: string | null; address_2: string | null; city: string | null }): string | null {
  const parts = [r.address_1, r.address_2, r.city].map((p) => (p ?? '').trim()).filter(Boolean)
  return parts.length ? parts.join(', ') : null
}

export async function loadPlacementSites(): Promise<PlacementSite[]> {
  await requireAdmin()
  const supabase = await createClient()

  // 1) Candidate detachments: active + geocoded. One query; client name embedded.
  // The site contact is read by the server, after requireAdmin() above; the callers gate the HR section (see below).
  const { data: dets, error: detsError } = await (createAdminClient() as any)
    .from('detachments')
    .select('id, name, client_id, city, area, address_1, address_2, latitude, longitude, reliever_ratio, md_bdo_pattern, contact_name, contact_number, min_years_experience, clients!client_id(name)')
    .in('status', DETACHMENT_ACTIVE_STATUSES)
    .not('latitude', 'is', null)
    .not('longitude', 'is', null)
  if (detsError) throw new Error(`loadPlacementSites: detachments: ${detsError.message}`)
  const rows: DetRow[] = (dets ?? []).map((d: any) => ({
    ...d,
    clients: Array.isArray(d.clients) ? (d.clients[0] ?? null) : d.clients ?? null,
  }))
  if (rows.length === 0) return []
  const detIds = rows.map((r) => r.id)

  // 2) Need — computed at the DEMAND-CHART CLUSTER level (detachments grouped by
  //    SA/DC + area pool their relievers, so manpower/reliever/MDDBDO are
  //    combined; singletons reduce to per-site). A main and its sub-detachments are ONE pool
  //    (spec §4): both get the cluster's need. Matches the Manpower Roster Computation
  //    "combined view". A site's cluster may include non-geocoded siblings, so we cluster
  //    ALL active detachments.
  const { needById, clusterByDet } = await computeClusterNeeds(supabase, detIds, getRequestTodayPHT())

  // 3) Screening criteria: batch-read client-default + detachment-override rows, resolve in JS.
  const SEL = 'id, client_id, detachment_id, min_age, max_age, min_height_cm, min_education, extra'
  const clientIds = [...new Set(rows.map((r) => r.client_id).filter(Boolean))] as string[]
  const [detCrit, cliCrit, cmdrRows, clientReqs] = await Promise.all([
    // Strict: a silently missing criteria row would show an unfit guard as fit.
    selectInChunksStrict<RawScreeningCriteria>(detIds, (chunk) =>
      (supabase as any).from('screening_criteria').select(SEL).in('detachment_id', chunk)),
    clientIds.length
      ? selectInChunksStrict<RawScreeningCriteria>(clientIds, (chunk) =>
          (supabase as any).from('screening_criteria').select(SEL).in('client_id', chunk))
      : Promise.resolve([] as RawScreeningCriteria[]),
    // Detachment Commanders — one small query (~87 rows total, no per-id .in()),
    // mapped per detachment. Multi-FK embed → explicit employees!employee_id hint.
    // full_name is roster-safe; contact_number is closed and read separately below.
    (supabase as any)
      .from('detachment_supervisors')
      .select('detachment_id, employee_id, employees!employee_id(full_name)')
      .eq('position', 'Detachment Commander')
      .then((r: { data: unknown }) => (r.data ?? []) as any[]),
    // Throws on failure: a silently missing client minimum would show an unfit guard as fit.
    loadClientRequirements(supabase),
  ])
  const detCritById = new Map<string, RawScreeningCriteria>()
  for (const c of detCrit) if (c.detachment_id) detCritById.set(c.detachment_id, c)
  const cliCritById = new Map<string, RawScreeningCriteria>()
  for (const c of cliCrit) if (c.client_id) cliCritById.set(c.client_id, c)
  const commanderByDet = new Map<string, { name: string | null; employeeId: string | null }>()
  for (const r of cmdrRows as any[]) {
    if (!r.detachment_id || commanderByDet.has(r.detachment_id)) continue
    const e = Array.isArray(r.employees) ? r.employees[0] : r.employees
    commanderByDet.set(r.detachment_id, { name: e?.full_name ?? null, employeeId: r.employee_id ?? null })
  }
  // Detachment Commander contact_number is a closed employees column —
  // service-role batch read, keyed by employee id, merged in below. This is a
  // different person's contact info from the searched guard/applicant (the
  // site's commander), shown so an admin/supervisor knows who to call —
  // unrelated to the guard-home-PII restriction on GuardFitInputs.
  const commanderContactById = await loadEmployeePii(
    Array.from(commanderByDet.values()).map((c) => c.employeeId),
    ['contact_number'],
    "loadPlacementSites' callers — requireAdminSection('human-resources') (Placement Finder / Fit)",
  )

  // 4) Assemble.
  return rows.map((r) => ({
    detachmentId: r.id,
    name: r.name,
    clientId: r.client_id,
    clientName: r.clients?.name ?? null,
    city: r.city,
    area: r.area,
    address: composeAddress(r),
    // The explicit MD-BDO field is sparsely filled; reliever_ratio holds the
    // same Manning-Day:Beat-Day-Off ratio on every site and drives the math.
    mdBdoPattern: r.md_bdo_pattern ?? r.reliever_ratio,
    contactName: r.contact_name ?? null,
    contactNumber: r.contact_number ?? null,
    commanderName: commanderByDet.get(r.id)?.name ?? null,
    commanderContact: commanderContactById.get(commanderByDet.get(r.id)?.employeeId ?? '')?.contact_number ?? null,
    clusterKey: clusterByDet.get(r.id)?.key ?? null,
    clusterMemberNames: clusterByDet.get(r.id)?.memberNames ?? [r.name],
    lat: r.latitude as number,
    lng: r.longitude as number,
    need: needById.get(r.id) ?? { need: 0, regularGap: 0, relieverGap: 0, source: 'none' },
    criteria: resolveScreeningCriteria(
      r.client_id ? cliCritById.get(r.client_id) ?? null : null,
      detCritById.get(r.id) ?? null,
    ),
    minYearsExperience: effectiveMinYears(clientReqs.get(r.client_id ?? '')?.values, r.min_years_experience),
  }))
}

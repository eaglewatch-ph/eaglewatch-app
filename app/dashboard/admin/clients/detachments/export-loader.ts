// app/dashboard/admin/clients/detachments/export-loader.ts
// Full-filtered export loader for the detachments masterlist.
// Mirrors the filters from clients/detachments/page.tsx: status, area, city, company (client_id), q
// (name/city/client search), my_sites and EVERY preset through the SAME shared helpers the list page uses
// (applyDetachmentFilters + resolveAndApplyPreset, then the drifting post-filter), so the file can never hold a
// different set than the screen. my_sites reads the caller's own pins (this runs as the signed-in admin's server
// action). data_gap is a map-only lens — the list does not filter on it, so neither does the CSV.
// `active_only=1` (the menu's default CSV) narrows an unfiltered status to the active statuses, so the everyday
// call list leaves out terminated sites; an explicit status filter always wins.
// ds_count / ns_count are raw data columns — exporting them is fine per CLAUDE.md #3
// (the rule forbids using them for "required headcount" logic, not listing them in CSVs).
// Used by Task 21 (CSV button) and Tasks 22/24 (PDFs).

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { applyDetachmentFilters, resolveAndApplyPreset, readRowsOrThrow, type FilterClient } from '@/lib/detachments/apply-filters'
import { parseDetachmentFilterFromParams } from '@/lib/detachments/filter'
import { readPinnedDetachmentIds } from '@/lib/dashboard/actions/my-sites'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { loadDetachmentDrift, type DriftInput, type DriftStatus } from '@/lib/detachments/drift'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { isPermanentOutStatus } from '@/lib/employee-statuses'

export type ExportRow = {
  detachment_id: string
  name: string
  status: string
  area: string
  city: string
  client: string
  client_number: string
  client_group: string
  phone: string
  commander: string
  commander_contact: string
  ds_count: string
  ns_count: string
  drift: string
}

// The page's old tab id for the operational section; everything else is already a DetachmentStatus.
const LEGACY_STATUS: Record<string, string> = { detachment: 'operational' }

export async function loadAllForExport(params: {
  searchParams?: Record<string, string | undefined>
}): Promise<ExportRow[]> {
  const supabase = await createClient()
  const sp = params.searchParams ?? {}

  // Same URL->filter parse the list page and map use. Status goes through it too (the old tab id is mapped
  // first), so a preset that scopes by status (no_commander) sees the explicit choice.
  const rawStatus = sp.status && sp.status !== 'all' ? (LEGACY_STATUS[sp.status] ?? sp.status) : undefined
  const filter = parseDetachmentFilterFromParams({
    area: sp.area, city: sp.city, company: sp.company, q: sp.q, preset: sp.preset, relation: sp.relation, my_sites: sp.my_sites, status: rawStatus,
    client_group: sp.client_group,
  })
  const activeOnly = sp.active_only === '1' && !filter.status

  // My Sites: the caller's pins. None pinned -> the list shows nothing, so the export is empty too.
  let pinnedIds: string[] = []
  if (filter.mySites) {
    pinnedIds = await readPinnedDetachmentIds()
    if (pinnedIds.length === 0) return []
  }

  // Resolve client names upfront for the search-token path (same pattern as
  // the page). Only needed when a q param is provided.
  let clientsForSearch: FilterClient[] = []
  const qTokens = sp.q ? tokenizeDetachmentSearch(sp.q) : []
  if (qTokens.length > 0 || filter.clientGroup) {
    // Paged + error-checked: a failed read rejects (the export reports a failure) instead of silently dropping the
    // client-name branch / Client Group filter and exporting a different set than the list shows.
    const clients = await readRowsOrThrow<{ id: string; name: string | null; client_number: number | null; client_group_id: string | null }>(
      'the client list', () => (supabase as any).from('clients').select('id, name, client_number, client_group_id'),
    )
    clientsForSearch = clients.map((c) => ({ id: c.id, name: c.name ?? '', client_number: c.client_number ?? null, client_group_id: c.client_group_id ?? null }))
  }

  // Fresh filtered query per page (builders are single-use); fetchAllRows
  // pages through all matches with no row cap. The site phone and the contact presets are read by the server:
  // exportDetachmentRows, the only caller, runs requireAdmin() and the Clients view gate first.
  const contactsDb = createAdminClient()
  const buildQuery = () => {
    let query = (contactsDb as any)
      .from('detachments')
      .select('id, detachment_id, name, status, area, city, contact_number, ds_count, ns_count, client_id, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time, clients(id, name, client_number, client_groups(id, name))')
      .order('name')

    // status / area / city / company / q tokens / my_sites / the query-level presets (dar_off, no_phone,
    // no_commander's active scope, the first half of no_client_emails).
    query = applyDetachmentFilters(query, filter, { clientList: clientsForSearch, pinnedIds, qTokens })
    return activeOnly ? query.in('status', [...DETACHMENT_ACTIVE_STATUSES]) : query
  }

  let raw = await fetchAllRows<{
    id: string
    detachment_id: string | null
    name: string | null
    status: string
    area: string | null
    city: string | null
    contact_number: string | null
    ds_count: number | null
    ns_count: number | null
    client_id: string | null
    duty_ds_start: string | null
    duty_ds_end: string | null
    duty_ns_start: string | null
    duty_ns_end: string | null
    shift_cutoff_time: string | null
    clients: { id: string; name: string | null; client_number: number | null; client_groups: { id: string; name: string } | null } | null
  }>(buildQuery)

  // JS-side presets (no_supervisor, no_commander, understaffed, critically_short, the no_client_emails second
  // pass, relation=main) and the Client Group filter: the SAME paged, error-checked resolver the masterlist page and bulk use (resolveAndApplyPreset), so the
  // exported set is identical to what's shown on screen (understaffed = authorized > 0 AND on_duty < authorized,
  // from the hourly detachment_coverage_health snapshot; a pooled sub's row — health 'pooled', own numbers only — is
  // excluded, the pool is counted once at its main). A failed read REJECTS — an export must never download an
  // empty or partial file. Presets with nothing to resolve (dar_off, no_phone, drifting, data_gap) pass through.
  raw = await resolveAndApplyPreset(supabase, raw, filter, clientsForSearch, contactsDb)

  const driftInputs: DriftInput[] = raw.map((r) => ({
    id: r.id, name: r.name ?? '', status: r.status,
    duty_ds_start: r.duty_ds_start, duty_ds_end: r.duty_ds_end,
    duty_ns_start: r.duty_ns_start, duty_ns_end: r.duty_ns_end,
    shift_cutoff_time: r.shift_cutoff_time,
  }))
  const driftCells = await loadDetachmentDrift(supabase, driftInputs, getRequestTodayPHT())
  if (filter.preset === 'drifting') raw = raw.filter((r) => driftCells.get(r.id)?.status === 'drift')
  // Detachment Commander name + mobile per site, so the export doubles as a
  // call list. One read of every DC row (a few hundred at most — no id
  // filter, so no URL-length concern); the mobile is a closed PII column,
  // read via loadEmployeePii behind exportDetachmentRows' gate.
  type DcRow = { id: string; detachment_id: string; employees: { id: string; full_name: string | null; status: string | null } | null }
  const dcRows = (await fetchAllRows<DcRow>(() => (supabase as any)
    .from('detachment_supervisors')
    .select('id, detachment_id, employees!employee_id(id, full_name, status)')
    .eq('position', 'Detachment Commander')))
    .filter((r) => r.employees && !isPermanentOutStatus(r.employees.status))
  const dcPii = await loadEmployeePii(
    dcRows.map((r) => r.employees?.id),
    ['contact_number'],
    'requireAdmin() + assertSectionView(clients) in exportDetachmentRows',
  )
  const dcBySite = new Map<string, { names: string[]; contacts: string[] }>()
  for (const r of dcRows) {
    const e = r.employees!
    const entry = dcBySite.get(r.detachment_id) ?? { names: [], contacts: [] }
    entry.names.push(e.full_name?.trim() || '—')
    entry.contacts.push(dcPii.get(e.id)?.contact_number?.trim() || '—')
    dcBySite.set(r.detachment_id, entry)
  }

  const driftLabel: Record<DriftStatus, string> = { drift: 'Drift', in_sync: 'In sync', none: '' }

  return raw.map((r) => ({
    detachment_id: r.detachment_id ?? '',
    name:          r.name ?? '',
    status:        r.status,
    area:          r.area ?? '',
    city:          r.city ?? '',
    client:        r.clients?.name ?? '',
    client_number: r.clients?.client_number != null ? String(r.clients.client_number) : '',
    client_group:  r.clients?.client_groups?.name ?? '',
    phone:         r.contact_number?.trim() ?? '',
    commander:     dcBySite.get(r.id)?.names.join('; ') ?? '',
    commander_contact: dcBySite.get(r.id)?.contacts.join('; ') ?? '',
    ds_count:      r.ds_count != null ? String(r.ds_count) : '',
    ns_count:      r.ns_count != null ? String(r.ns_count) : '',
    drift:         driftLabel[driftCells.get(r.id)?.status ?? 'none'],
  }))
}

export const exportColumns: ColumnDef<ExportRow>[] = [
  { label: 'Detachment ID', field: 'detachment_id' },
  { label: 'Name',          field: 'name' },
  { label: 'Status',        field: 'status' },
  { label: 'Area',          field: 'area' },
  { label: 'City',          field: 'city' },
  { label: 'Client',        field: 'client' },
  { label: 'Client ID',     field: 'client_number' },
  { label: 'Group',         field: 'client_group' },
  { label: 'Phone',         field: 'phone' },
  { label: 'Detachment Commander', field: 'commander' },
  { label: 'Commander Contact',    field: 'commander_contact' },
  { label: 'DS Count',      field: 'ds_count' },
  { label: 'NS Count',      field: 'ns_count' },
  { label: 'Drift',         field: 'drift' },
]

export const exportFilename = 'detachments'

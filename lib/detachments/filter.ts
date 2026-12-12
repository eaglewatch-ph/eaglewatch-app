// Pure filter model for the detachment masterlist. Used by the result-summary
// chips (page/client) AND as the opaque SerializedFilter the bulk engine
// round-trips for "select all N matching" (re-resolved server-side in
// bulk-actions.ts — never an N-UUID array).
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import type { ActiveFilter } from '@/components/admin/queue-page/result-summary'
import type { DetachmentStatus } from '@/types/master-lists'

export type DetachmentPreset = 'dar_off' | 'no_supervisor' | 'understaffed' | 'critically_short' | 'drifting' | 'no_client_emails' | 'data_gap' | 'no_phone' | 'no_commander'

export type DetachmentRelation = 'main' | 'sub'

export type DetachmentFilter = {
  area?: string
  city?: string
  company?: string   // client_id
  /** '' / unset = all, 'none' = the site's company has no Client Group, else a client_groups.id. A JS post-filter
   *  (postFilterByClientGroup) — 'No group' is ~90 companies, too wide for an .in() on client_id. */
  clientGroup?: string
  q?: string
  mySites?: boolean
  preset?: DetachmentPreset
  status?: DetachmentStatus
  /** 'main' = detachments that have at least one sub; 'sub' = detachments that sit under a main. */
  relation?: DetachmentRelation
}

export const PRESET_LABELS: Record<DetachmentPreset, string> = {
  dar_off: 'DAR not enabled',
  no_supervisor: 'No supervisor',
  understaffed: 'Understaffed today',
  critically_short: 'Critically short today',
  drifting: 'Drifting',
  no_client_emails: 'No client emails',
  data_gap: 'Data gaps',
  no_phone: 'No site phone',
  no_commander: 'No commander',
}

// One source for "is this a known preset key" — both parsers below use it, so
// a new preset only has to be added to the type and PRESET_LABELS.
export function isDetachmentPreset(v: unknown): v is DetachmentPreset {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(PRESET_LABELS, v)
}

export const STATUS_LABELS: Record<DetachmentStatus, string> = {
  operational: 'Operational',
  single_post: 'Single-post',
  terminated: 'Terminated',
}

export const RELATION_LABELS: Record<DetachmentRelation, string> = {
  main: 'Main detachments',
  sub: 'Sub-detachments',
}

const BASE_PATH = '/dashboard/admin/clients/detachments'

export function serializeDetachmentFilter(f: DetachmentFilter): SerializedFilter {
  const s: SerializedFilter = {}
  if (f.area) s.area = f.area
  if (f.city) s.city = f.city
  if (f.company) s.company = f.company
  if (f.clientGroup) s.clientGroup = f.clientGroup
  if (f.q) s.q = f.q
  if (f.mySites) s.mySites = true
  if (f.preset) s.preset = f.preset
  if (f.status) s.status = f.status
  if (f.relation) s.relation = f.relation
  return s
}

// Parse from the bulk engine's SERIALIZED form (camelCase, typed values — e.g.
// `mySites: true`). This is what serializeDetachmentFilter produces and what the
// "select all N matching" bulk flow round-trips. NOT the same as the raw URL form
// below — use parseDetachmentFilterFromParams for URL search params.
export function parseDetachmentFilter(s: SerializedFilter): DetachmentFilter {
  const f: DetachmentFilter = {}
  if (typeof s.area === 'string' && s.area) f.area = s.area
  if (typeof s.city === 'string' && s.city) f.city = s.city
  if (typeof s.company === 'string' && s.company) f.company = s.company
  if (typeof s.clientGroup === 'string' && s.clientGroup) f.clientGroup = s.clientGroup
  if (typeof s.q === 'string' && s.q) f.q = s.q
  if (s.mySites === true) f.mySites = true
  if (isDetachmentPreset(s.preset)) f.preset = s.preset
  if (s.status === 'operational' || s.status === 'single_post' || s.status === 'terminated') f.status = s.status
  if (s.relation === 'main' || s.relation === 'sub') f.relation = s.relation
  return f
}

// Parse from RAW URL search params (the form the masterlist page reads, e.g.
// `?my_sites=1&company=<id>`). The page loader AND the map loader share this so
// map pins always match the table for the SAME URL — the "my_sites" flag in
// particular is spelled `my_sites=1` in the URL, NOT `mySites: true`, so the
// SerializedFilter parser above would silently miss it.
export function parseDetachmentFilterFromParams(
  params: Record<string, string | string[] | undefined>,
): DetachmentFilter {
  const one = (v: string | string[] | undefined): string | undefined =>
    (Array.isArray(v) ? v[0] : v) || undefined
  const presetRaw = one(params.preset)
  const preset: DetachmentPreset | undefined = isDetachmentPreset(presetRaw) ? presetRaw : undefined
  const f: DetachmentFilter = {
    area: one(params.area),
    city: one(params.city),
    company: one(params.company),
    q: one(params.q),
    preset,
  }
  const clientGroupRaw = one(params.client_group)
  if (clientGroupRaw) f.clientGroup = clientGroupRaw
  if (params.my_sites === '1') f.mySites = true
  const statusRaw = one(params.status)
  if (statusRaw === 'operational' || statusRaw === 'single_post' || statusRaw === 'terminated') f.status = statusRaw
  const relationRaw = one(params.relation)
  if (relationRaw === 'main' || relationRaw === 'sub') f.relation = relationRaw
  return f
}

function groupLabel(clientGroup: string, groupNames: Record<string, string>): string {
  return clientGroup === 'none' ? 'No group' : `Group: ${groupNames[clientGroup] ?? clientGroup}`
}

export function buildFilterSummary(
  f: DetachmentFilter,
  clientNames: Record<string, string>,
  groupNames: Record<string, string> = {},
): string {
  const parts: string[] = []
  if (f.area) parts.push(`Area: ${f.area}`)
  if (f.city) parts.push(`City: ${f.city}`)
  if (f.company) parts.push(`Company: ${clientNames[f.company] ?? f.company}`)
  if (f.clientGroup) parts.push(groupLabel(f.clientGroup, groupNames))
  if (f.q) parts.push(`Search: “${f.q}”`)
  if (f.mySites) parts.push('My Sites')
  if (f.preset) parts.push(PRESET_LABELS[f.preset])
  if (f.status) parts.push(`Status: ${STATUS_LABELS[f.status]}`)
  if (f.relation) parts.push(RELATION_LABELS[f.relation])
  return parts.length > 0 ? parts.join(' · ') : 'All detachments'
}

export function buildActiveFilters(
  f: DetachmentFilter,
  clientNames: Record<string, string>,
  basePath: string = BASE_PATH,
  groupNames: Record<string, string> = {},
): ActiveFilter[] {
  const present: { key: string; param: string; label: string }[] = []
  if (f.area)    present.push({ key: 'area',     param: 'area',     label: `Area: ${f.area}` })
  if (f.city)    present.push({ key: 'city',     param: 'city',     label: `City: ${f.city}` })
  if (f.company) present.push({ key: 'company',  param: 'company',  label: `Company: ${clientNames[f.company] ?? f.company}` })
  if (f.clientGroup) present.push({ key: 'client_group', param: 'client_group', label: groupLabel(f.clientGroup, groupNames) })
  if (f.q)       present.push({ key: 'q',        param: 'q',        label: `Search: “${f.q}”` })
  if (f.mySites) present.push({ key: 'my_sites', param: 'my_sites', label: 'My Sites' })
  if (f.preset)  present.push({ key: 'preset',   param: 'preset',   label: PRESET_LABELS[f.preset] })
  if (f.status)  present.push({ key: 'status',   param: 'status',   label: `Status: ${STATUS_LABELS[f.status]}` })
  if (f.relation) present.push({ key: 'relation', param: 'relation', label: RELATION_LABELS[f.relation] })

  const paramValue: Record<string, string> = {}
  if (f.area)    paramValue.area = f.area
  if (f.city)    paramValue.city = f.city
  if (f.company) paramValue.company = f.company
  if (f.clientGroup) paramValue.client_group = f.clientGroup
  if (f.q)       paramValue.q = f.q
  if (f.mySites) paramValue.my_sites = '1'
  if (f.preset)  paramValue.preset = f.preset
  if (f.status)  paramValue.status = f.status
  if (f.relation) paramValue.relation = f.relation

  return present.map((p) => {
    const sp = new URLSearchParams()
    for (const [k, v] of Object.entries(paramValue)) {
      if (k === p.param) continue
      sp.set(k, v)
    }
    const qs = sp.toString()
    return { key: p.key, label: p.label, clearHref: qs ? `${basePath}?${qs}` : basePath }
  })
}

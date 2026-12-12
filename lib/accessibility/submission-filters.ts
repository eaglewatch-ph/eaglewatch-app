// Pure scope resolution for the All submissions tab's detachment / SA group filter. No server imports: the page and the CSV export both call
// it, so the CSV and the screen always cover the same guards.
import { isUuid } from '@/lib/uuid'
import type { SaGroupMap } from '@/lib/doc201/sa-grouping'

/** An SA group of more stores than this is not filtered (the id list rides in one `.in()` URL; CLAUDE.md keeps those under 100). */
export const SUBMISSION_FILTER_MAX_DETACHMENTS = 90

export type SubmissionScope = {
  /** Detachments to restrict the report list to; null = no restriction (no filter, an unknown key, or over the cap). */
  detachmentIds: string[] | null
  /** The SA group's row label for the chip; null when no SA group applies (a detachment's own name is resolved by the page). */
  label: string | null
  /** The SA group named more stores than SUBMISSION_FILTER_MAX_DETACHMENTS: nothing is filtered and the page says so. */
  overCap: boolean
}

/** ?detachment= (a detachment uuid) wins over ?sagroup= (a group key from loadChainSaGroups); anything unrecognised is ignored. */
export function resolveSubmissionScope(input: {
  detachment: string | null; saGroup: string | null; groups: SaGroupMap
}): SubmissionScope {
  if (isUuid(input.detachment)) return { detachmentIds: [input.detachment.toLowerCase()], label: null, overCap: false }
  const key = input.saGroup
  if (!key) return { detachmentIds: null, label: null, overCap: false }
  const ids: string[] = []
  let label: string | null = null
  for (const [id, info] of Object.entries(input.groups)) {
    if (info?.key !== key) continue
    ids.push(id)
    label = info.label
  }
  if (ids.length === 0) return { detachmentIds: null, label: null, overCap: false }
  if (ids.length > SUBMISSION_FILTER_MAX_DETACHMENTS) return { detachmentIds: null, label, overCap: true }
  return { detachmentIds: ids, label, overCap: false }
}

/** The distinct SA groups of the map as picker options, sorted by label. */
export function saGroupOptions(groups: SaGroupMap): Array<{ key: string; label: string }> {
  const byKey = new Map<string, string>()
  for (const info of Object.values(groups)) if (info) byKey.set(info.key, info.label)
  return [...byKey].map(([key, label]) => ({ key, label })).sort((a, b) => a.label.localeCompare(b.label))
}

export const SUBMISSION_OVER_CAP_NOTICE = 'This SA group has too many stores to filter at once; showing every submission.'

/** The "Supervisor check" filter of the All submissions tab (`?check=`): one value per label of the address-check column. */
export const CHECK_FILTERS = ['waiting', 'overdue', 'flagged', 'confirmed', 'carried', 'superseded', 'hr_ruled', 'case_open'] as const
export type CheckFilter = (typeof CHECK_FILTERS)[number]

export const CHECK_FILTER_LABELS: Record<CheckFilter, string> = {
  waiting: 'Waiting',
  overdue: 'Unconfirmed > 7 days',
  flagged: 'Flagged',
  confirmed: 'Confirmed',
  carried: 'Carried',
  superseded: 'Superseded',
  hr_ruled: 'HR ruled',
  case_open: 'Case open',
}

/** Resolve a raw `?check=` to a known filter; anything else (absent, unknown, repeated) is no filter. */
export function normalizeCheckFilter(raw: string | string[] | null | undefined): CheckFilter | null {
  const v = Array.isArray(raw) ? raw[0] : raw
  return (CHECK_FILTERS as readonly string[]).includes(v ?? '') ? (v as CheckFilter) : null
}

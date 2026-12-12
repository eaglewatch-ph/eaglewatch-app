// lib/dashboard/health/expiry-calendar.ts
// Tier-5 expiry calendar loader (spec §4) — full-width, LIVE. Deliberately
// NOT part of the health cards (getHealthCard): different render slot (below the Tier-2
// sections) + its own two-classification gate. cache()'d so the RSC card and
// any future consumer share one compute per request.
//
// Sources, each gated by viewer classification:
//   employee documents          → 'operations'  (spec §4 says 'human-resources',
//                                  which is NOT a valid AdminClassification —
//                                  same correction as spec §3.3–3.7)
//   temporary IDOF augmentations → 'deployment'
//
// Spec rules honored here:
//   - Show ALL docs in window regardless of reminded_thresholds (notify stamp).
//   - Inactive employees filtered in JS (matches document-reminder-sweep).
//   - idof_entries has NO PostgREST FK to detachments — names resolved via
//     chunkedIn batch lookup, never an embed.
//   - end_date IS NULL = open-ended temporary post → excluded by the BETWEEN.

import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canSeeClassification } from '@/lib/dashboard/rbac-visibility'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { chunkedIn } from '@/lib/dar/list-dar-rows'
import { RESIGNATION_LETTER_DOC_KEY } from '@/lib/employees/documents-pure'
import {
  buildExpiryDays,
  sortExpiryItems,
  type ExpiryCalendarData,
  type ExpiryItem,
} from './expiry-calendar-pure'

const DOCS_HREF = '/dashboard/admin/deployment/expiring-files?window=7'

async function fetchDocItems(supabase: any, today: string, end: string): Promise<ExpiryItem[]> {
  const { data, error } = await supabase
    .from('employee_document_records')
    .select(
      'id, expiry_date, employee_id, ' +
      'document_types!document_type_id(label, key), employees!employee_id(full_name, status)',
    )
    .gte('expiry_date', today)
    .lte('expiry_date', end)
    .order('expiry_date', { ascending: true })
    .limit(500)
  if (error) throw error
  const inactive = EMPLOYEE_INACTIVE_STATUSES as readonly string[]
  return (data ?? [])
    // A resignation letter's date is the last working day, not an expiry: the drill-down (records-query) hides it, so the strip does too (#2607).
    .filter((r: any) => r.employees && !inactive.includes(r.employees.status) && r.document_types?.key !== RESIGNATION_LETTER_DOC_KEY)
    .map((r: any): ExpiryItem => ({
      id: `doc-${r.id}`,
      source: 'document',
      date: r.expiry_date,
      label: r.document_types?.label ?? 'Document',
      subject: r.employees?.full_name ?? '(unknown)',
      href: DOCS_HREF,
    }))
}

async function fetchIdofItems(supabase: any, today: string, end: string): Promise<ExpiryItem[]> {
  const { data, error } = await supabase
    .from('idof_entries')
    .select('id, detachment_id, post_assignment, end_date')
    .eq('post_type', 'temporary')
    .not('end_date', 'is', null)
    .gte('end_date', today)
    .lte('end_date', end)
    .order('end_date', { ascending: true })
    .limit(200)
  if (error) throw error
  const rows: any[] = data ?? []

  const detIds = [...new Set(rows.map(r => r.detachment_id).filter(Boolean))] as string[]
  const dets = await chunkedIn(detIds, async chunk => {
    const { data: d, error: e } = await supabase
      .from('detachments')
      .select('id, name')
      .in('id', chunk)
    if (e) throw e
    return (d ?? []) as Array<{ id: string; name: string | null }>
  })
  const nameById = new Map(dets.map(d => [d.id, d.name]))

  return rows.map((r): ExpiryItem => ({
    id: `idof-${r.id}`,
    source: 'idof',
    date: r.end_date,
    label: r.post_assignment ?? 'Temporary augmentation',
    subject: nameById.get(r.detachment_id) ?? '(unknown detachment)',
    href: `/dashboard/admin/clients/detachments/${r.detachment_id}`,
  }))
}

export const getExpiryCalendar = cache(async (): Promise<ExpiryCalendarData | null> => {
  const access = await getAdminAccess()
  const canSeeDocs = canSeeClassification(access, 'operations')
  const canSeeIdof = canSeeClassification(access, 'deployment')
  if (!canSeeDocs && !canSeeIdof) return null

  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const end = addDaysPHT(today, 6)

  // A failed source degrades to empty — never crashes the strip (mirrors
  // the allSettled posture of getHealthCard).
  const [docsSettled, idofsSettled] = await Promise.allSettled([
    canSeeDocs ? fetchDocItems(supabase as any, today, end) : Promise.resolve([]),
    canSeeIdof ? fetchIdofItems(supabase as any, today, end) : Promise.resolve([]),
  ])
  const docs = docsSettled.status === 'fulfilled' ? docsSettled.value : []
  const idofs = idofsSettled.status === 'fulfilled' ? idofsSettled.value : []

  const items = sortExpiryItems([...docs, ...idofs])
  return {
    days: buildExpiryDays(items, today),
    items,
    canSeeDocs,
    canSeeIdof,
    asOfMs: Date.now(),
  }
})

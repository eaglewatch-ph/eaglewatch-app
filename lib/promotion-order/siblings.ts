// Server helper: find sibling detachments that share a detachment's Detachment
// Commander. Used by the Promotion Order cluster picker (merge sibling sites
// onto one sheet) and the detachment top-of-page cluster shortcut.

import { createClient } from '@/lib/supabase/server'
import { formatSignatoryName } from '@/lib/movements/format'

const DC = 'Detachment Commander'
const ACTIVE_DET_STATUSES = ['operational', 'single_post']

export interface DcSiblings {
  /** The detachment's DC (employee id / name), or null when unassigned. */
  dcEmployeeId: string | null
  dcName: string | null
  /** Other ACTIVE detachments where the same person is DC (excludes self). */
  siblings: { id: string; name: string }[]
}

export async function getDcSiblingDetachments(detachmentId: string): Promise<DcSiblings> {
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: dcRow } = await (supabase as any)
    .from('detachment_supervisors')
    .select('employee_id, employees!inner(full_name, first_name, last_name)')
    .eq('detachment_id', detachmentId)
    .eq('position', DC)
    .limit(1)
    .maybeSingle()

  const dcEmployeeId = (dcRow?.employee_id as string | undefined) ?? null
  const dcName = dcRow?.employees ? (formatSignatoryName(dcRow.employees) || null) : null
  if (!dcEmployeeId) return { dcEmployeeId: null, dcName: null, siblings: [] }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: dcAssignments } = await (supabase as any)
    .from('detachment_supervisors')
    .select('detachment_id')
    .eq('employee_id', dcEmployeeId)
    .eq('position', DC)

  const siblingIds = Array.from(
    new Set(((dcAssignments ?? []) as { detachment_id: string }[]).map((r) => r.detachment_id)),
  ).filter((d) => d !== detachmentId)
  if (siblingIds.length === 0) return { dcEmployeeId, dcName, siblings: [] }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: sibDets } = await (supabase as any)
    .from('detachments')
    .select('id, name, status')
    .in('id', siblingIds)
    .order('name')

  const siblings = ((sibDets ?? []) as { id: string; name: string | null; status: string }[])
    .filter((d) => ACTIVE_DET_STATUSES.includes(d.status))
    .map((d) => ({ id: d.id, name: d.name ?? '(unnamed)' }))

  return { dcEmployeeId, dcName, siblings }
}

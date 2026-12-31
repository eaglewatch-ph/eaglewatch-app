// The filters and words of "Promotions and changes", shared by the tab, its table and the CSV. Client-safe.
import { SUPERVISOR_CHANGE_CATEGORY, type SupervisorChange, type SupervisorChangeKind } from '@/lib/employees/supervisor-changes'
import { RECLASSIFY_TYPE_LABEL, type ReclassifiableType } from '@/lib/employees/reclassify-pure'
import { POSITION_SHORT } from '@/lib/allowance/types'

/** The day position changes started being recorded. */
export const CHANGES_RECORDED_FROM = '2026-12-31'

export const CHANGE_FILTERS = [
  { value: 'promotions', label: 'Promotions' },
  { value: 'positions', label: 'Position changes' },
  { value: 'detachments', label: 'Detachment changes' },
  { value: 'demotions_roles', label: 'Demotions and role changes' },
  { value: 'no_reason', label: 'No reason' },
] as const
export type ChangeFilter = (typeof CHANGE_FILTERS)[number]['value']

export const parseChangeFilter = (value: string | null | undefined): ChangeFilter | undefined =>
  CHANGE_FILTERS.find((f) => f.value === value)?.value

/** A promotion, demotion or role change nobody gave a reason for: the lines that offer "Add reason". */
export const needsReason = (c: Pick<SupervisorChange, 'classificationId' | 'reason'>): boolean => !!c.classificationId && !c.reason

export function filterChanges(
  changes: readonly SupervisorChange[],
  { kind, from, to, q }: { kind?: ChangeFilter; from?: string; to?: string; q?: string },
): SupervisorChange[] {
  const search = q?.trim().toLowerCase()
  return changes.filter((c) =>
    (!kind || (kind === 'no_reason' ? needsReason(c) : SUPERVISOR_CHANGE_CATEGORY[c.kind] === kind))
    && (!from || c.date >= from)
    && (!to || c.date <= to)
    && (!search || [c.employeeName, c.guardCode, c.detachmentName, c.fromDetachmentName].some((v) => v?.toLowerCase().includes(search))))
}

export const CHANGE_WORD: Record<SupervisorChangeKind, string> = {
  promotion: 'Promoted', demotion: 'Demoted', role: 'Role change', position: 'Position', added: 'Added', removed: 'Removed', moved: 'Moved',
}

const typeLabel = (type: string | null) => (type ? RECLASSIFY_TYPE_LABEL[type as ReclassifiableType] ?? type : '')
const short = (position: string | null) => (position ? (POSITION_SHORT as Record<string, string>)[position] ?? position : '')

/** What changed: the two roles of a promotion or role change, else the position(s). */
export function changeFromTo(c: SupervisorChange): { from: string; to: string } {
  if (c.classificationId) return { from: typeLabel(c.fromType), to: c.toPosition ?? typeLabel(c.toType) }
  if (c.kind === 'position') return { from: short(c.fromPosition), to: short(c.toPosition) }
  return { from: '', to: (c.toPosition ?? c.fromPosition) ?? '' }
}

export const changeDetail = (c: SupervisorChange): string => {
  const { from, to } = changeFromTo(c)
  return from && to ? `${from} → ${to}` : to || from
}

export const changeSite = (c: SupervisorChange): string =>
  c.kind === 'moved' ? `${c.fromDetachmentName ?? '—'} → ${c.detachmentName ?? '—'}` : c.detachmentName ?? '—'

export const changedBy = (c: SupervisorChange): string => (c.actorId ? c.actorName ?? '—' : 'By the app')

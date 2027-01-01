// lib/detachments/lifecycle-form.ts
// The edit form's status / start / termination-date triple + the "what the user saw" triple (hidden inputs), so the
// server saves them together through save_detachment_lifecycle and can tell a stale tab from a real change.
import type { DetachmentStatus } from '@/types/master-lists'
import type { ReopenChoice } from './termination'
import type { RequirementValues } from '@/lib/client-requirements/fields'

const s = (v: FormDataEntryValue | null): string | null => {
  const t = typeof v === 'string' ? v.trim() : ''
  return t.length ? t : null
}

export type LifecycleTriple = { status: string; startDate: string | null; endDate: string | null }

/** The detachment form's action result. `lifecycle` is the COMMITTED triple once the lifecycle RPC saved, on every response after that. */
/** `storeType` is the McDo classification once the post form's McDo store type was saved (null = Corporate), so the form's baseline moves with it. */
/** `requirements` is what the row now stores, on every response of a save that wrote it, so the form's "opened with" moves too. */
/** `saved` names the other columns this save committed (also on a partial save): the form's "opened with" moves for those only. */
export type DetachmentFormState = { error?: string; ok?: true; warning?: string; lifecycle?: LifecycleTriple; storeType?: { classification: 'franchise' | null }; requirements?: RequirementValues; saved?: string[] }

export type LifecycleForm = {
  status: DetachmentStatus
  startDate: string | null
  endDate: string | null
  reopen: ReopenChoice | null
  initial: LifecycleTriple
}

export function parseLifecycleForm(
  fd: FormData,
  fallback: { status: string; start_date: string | null; end_date: string | null } | null,
): LifecycleForm {
  const status = (s(fd.get('status')) ?? 'operational') as DetachmentStatus
  const reopenKind = s(fd.get('reopen'))
  const reopen: ReopenChoice | null = reopenKind === 'mistake' ? { kind: 'mistake' }
    : reopenKind === 'reopened' ? { kind: 'reopened', on: s(fd.get('reopened_on')) ?? '' } : null
  const hasInitial = fd.get('initial_status') !== null
  return {
    status,
    startDate: s(fd.get('start_date')),
    endDate: status === 'terminated' ? s(fd.get('end_date')) : null,
    reopen,
    initial: hasInitial
      ? { status: s(fd.get('initial_status')) ?? '', startDate: s(fd.get('initial_start_date')), endDate: s(fd.get('initial_end_date')) }
      : { status: fallback?.status ?? '', startDate: fallback?.start_date ?? null, endDate: fallback?.end_date ?? null },
  }
}

export function lifecycleChanged(lc: LifecycleForm): boolean {
  return lc.status !== lc.initial.status || lc.startDate !== lc.initial.startDate || lc.endDate !== lc.initial.endDate
}

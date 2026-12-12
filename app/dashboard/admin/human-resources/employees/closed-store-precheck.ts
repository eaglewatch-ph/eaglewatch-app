// 3b-1 B9 (closed-store checks, #1778): the HR create / edit form pre-check. A form that would NEWLY put a not-permanently-out guard on a
// terminated store is refused with a form error before anything is written. The decision is the database helper
// public.gm_closed_store_conflict (the same SQL every other writer uses: no TS twin here, so no drift); this file only asks it and words
// the answer.
//
// NOT SERIALIZED: p_lock is false, so no lock spans the later insert / update. A store terminated in the few milliseconds between this
// check and the write still lets the guard through; that window is accepted (the form is admin-only and rare) and the "closed-store
// active guards" anomaly reports the residue. The other writers (gm_commit_transition, gm_file_movement, ...) take the lock under the
// guard's row lock; an HR form has no such lock to share.
//
// Plain module (no 'use server'): actions.ts imports it. No logging of names or database text (h14, h34).

import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { formatDatePHT } from '@/lib/datetime/pht'
import { parseClosedStoreReply } from '@/lib/movements/closed-store'

export const CLOSED_STORE_CHECK_FAILED_MESSAGE = 'Could not check whether that store is still open. Try again.'

/** The fixed form error: "<store>, which closed on <date>, can't take this guard. Pick an open store." */
export function hrClosedStoreMessage(reply: unknown): string {
  const info = parseClosedStoreReply(reply)
  const store = info.detachmentName ?? 'That store'
  const when = info.endDate ? `which closed on ${formatDatePHT(info.endDate)}` : 'which is closed'
  return `${store}, ${when}, can't take this guard. Pick an open store.`
}

/**
 * Returns the form error text when saving (newStatus, newDet) over (curStatus, curDet) would NEWLY put the guard on a closed store,
 * else null. `cur*` is (null, null) for a create. Skips the database call when the result cannot conflict (no store, or a
 * permanent-out status): the helper would answer NULL anyway. A failed check is a refusal with fixed text (nothing is written, the
 * admin retries); the database text never reaches the form.
 */
export async function hrClosedStoreError(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  input: { curStatus: string | null; curDet: string | null; newStatus: string | null; newDet: string | null },
): Promise<string | null> {
  if (!input.newDet || isPermanentOutStatus(input.newStatus)) return null
  try {
    const { data, error } = await supabase.rpc('gm_closed_store_conflict', {
      p_cur_status: input.curStatus,
      p_cur_det: input.curDet,
      p_new_status: input.newStatus,
      p_new_det: input.newDet,
      p_lock: false,
    })
    if (error) {
      console.error('[hr-employee-form] closed-store check failed')
      return CLOSED_STORE_CHECK_FAILED_MESSAGE
    }
    return data ? hrClosedStoreMessage(data) : null
  } catch {
    console.error('[hr-employee-form] closed-store check threw')
    return CLOSED_STORE_CHECK_FAILED_MESSAGE
  }
}

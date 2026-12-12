// Delivery state of a page of UIR rows for the chips (plan Task 11). One chunked, error-checked read through the CALLER's
// session client, so the row policy scopes it exactly like the UIR list itself. A failed read shows no chips (and logs a
// constant line) instead of failing the page.
import 'server-only'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { McdoChipData } from '@/components/reports/McdoSendChip'
import type { HoldReason, SendState } from './types'

type ChipRow = {
  uir_id: string
  state: SendState
  hold_reasons: HoldReason[] | null
  edited_after_send: boolean
  ineligible_after_send: boolean
}

export async function loadMcdoChips(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  uirIds: string[],
): Promise<Record<string, McdoChipData>> {
  if (uirIds.length === 0) return {}
  try {
    const rows = await selectAllInChunks<ChipRow>(
      uirIds,
      (chunk) =>
        supabase.from('uir_mcdo_sends').select('uir_id, state, hold_reasons, edited_after_send, ineligible_after_send').in('uir_id', chunk),
      { tiebreak: 'uir_id' },
    )
    const out: Record<string, McdoChipData> = {}
    for (const r of rows) {
      out[r.uir_id] = {
        state: r.state,
        holdReasons: r.hold_reasons ?? [],
        editedAfterSend: r.edited_after_send,
        ineligibleAfterSend: r.ineligible_after_send,
      }
    }
    return out
  } catch (error) {
    console.error('[mcdo-form] chip read failed', { error })
    return {}
  }
}

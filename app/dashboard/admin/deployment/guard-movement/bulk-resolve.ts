'use server'

// "Select all matching" for the Guard Movements queue (spec §5.3): the server
// resolves a filter selection into rows. Read-only, but it names every guard
// the filter matches, so it carries the same gate as the bulk write it feeds.

import type { BulkSelection, RecountSelectionResult } from '@/components/admin/queue-page/bulk-selection'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import type { GmBulkAction } from '@/lib/movements/bulk-eligibility'
import {
  GM_IDS_TOO_MANY_ERROR, GM_INVALID_FILTER_ERROR, GM_READ_CEILING_ERROR,
  readGmRows, resolveGmRows, type GmResolveResult,
} from '@/lib/movements/resolve-selection'
import { createClient } from '@/lib/supabase/server'

const ACTIONS: readonly string[] = ['acknowledge', 'approve_rbtd', 'flag', 'cancel', 'print']

export async function resolveGmSelection(input: {
  selection: BulkSelection
  action: GmBulkAction
}): Promise<GmResolveResult> {
  const gate = await requireAdminSectionEdit('deployment', 'select guard movements in bulk')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!input || !ACTIONS.includes(input.action)) return { ok: false, error: 'Unsupported bulk action.' }
  const supabase = await createClient()
  return resolveGmRows(supabase, input.selection, input.action)
}

export async function recountGmSelection(selection: BulkSelection): Promise<RecountSelectionResult> {
  const gate = await requireAdminSectionEdit('deployment', 'count guard movements')
  if (!gate.ok) throw new Error(gate.error)
  // The confirm dialog shows "matching minus exclusions" (the shell's count), so
  // recount the same thing — count only: read ceiling yes, eligibility and the
  // 200 action cap no (those apply at run time, per action).
  const r = await readGmRows(await createClient(), selection)
  if (!r.ok) {
    // A DEFINITIVE refusal (over the read ceiling, too many ids, a malformed filter) is RETURNED so the confirm
    // dialog can show it: a thrown message never reaches the screen (Next strips it in prod) and a Retry could
    // not change the answer. A transient read failure still throws -> generic alert + Retry.
    if (r.error === GM_READ_CEILING_ERROR || r.error === GM_IDS_TOO_MANY_ERROR || r.error === GM_INVALID_FILTER_ERROR) {
      return { error: r.error }
    }
    throw new Error(r.error)
  }
  return r.rows.length
}

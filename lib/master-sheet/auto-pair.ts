import 'server-only'
import * as Sentry from '@sentry/nextjs'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadAllLinks } from './links'
import { suggestPairs, type PairDetachment } from './pairing'
import type { SheetRow } from './types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

export type AutoPair = { sheetRowId: string; detachmentId: string; /** The app-side name the exact match was made on: the database re-checks it at write time. */ detachmentName: string }

// The database call never waits for a staff edit: when it cannot get its locks it ends 55P03 with nothing written (migration 20270118120000, #2808). A busy
// moment is retried a little later; if it stays busy the day's pairs wait for the next run, and that is reported so a run of such days is seen.
const LOCK_NOT_AVAILABLE = '55P03'
const BUSY_RETRIES = 2
const BUSY_RETRY_DELAY_MS = 3000

/**
 * The daily check's own pairing step: pairs the STRICT exact name matches of the run just read (the same `exact` rating the "Confirm all exact
 * matches" button uses; a slash row is never exact) through master_sheet_auto_pair, which re-checks every rule in the database and skips any pair
 * that no longer holds. Never fails the check: every error is logged and the check goes on to compare and publish. The database writes the audit event (one
 * per call that paired at least one row) in the same transaction as the links.
 */
export async function autoPairExact(sb: AdminClient, runId: string, rows: SheetRow[]): Promise<number> {
  try {
    const dets = await fetchAllRows<PairDetachment>(() => sb.from('detachments').select('id, name, status, parent_detachment_id, is_main_office'))
    const links = await loadAllLinks(sb)
    const pairs: AutoPair[] = suggestPairs(rows, dets, links)
      .filter((s) => s.confidence === 'exact')
      .map((s) => ({ sheetRowId: s.sheetRowId, detachmentId: s.candidates[0].id, detachmentName: s.candidates[0].name }))
    if (pairs.length === 0) return 0
    const args = {
      p_run_id: runId,
      p_pairs: pairs.map((p) => ({ sheet_row_id: p.sheetRowId, detachment_id: p.detachmentId, detachment_name: p.detachmentName })),
    }
    for (let retry = 0; ; retry++) {
      const { data, error } = await sb.rpc('master_sheet_auto_pair', args)
      if (!error) {
        // What the database actually wrote (it skips any offered pair that no longer holds). It also wrote the audit row, in the same transaction.
        return Array.isArray(data) ? data.length : 0
      }
      if (error.code === LOCK_NOT_AVAILABLE && retry < BUSY_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_DELAY_MS))
        continue
      }
      console.error('[master-sheet] auto-pair failed', { runId, code: error.code })
      if (error.code === LOCK_NOT_AVAILABLE) {
        // A constant message (one recurring Sentry issue), never the database text.
        try {
          Sentry.captureException(new Error('master_sheet_auto_pair yielded to staff edits on every attempt'), { tags: { area: 'master_sheet_auto_pair', code: LOCK_NOT_AVAILABLE } })
        } catch { /* reporting must never fail the check */ }
      }
      return 0
    }
  } catch (e) {
    console.error('[master-sheet] auto-pair failed', { runId, error: e })
    return 0
  }
}

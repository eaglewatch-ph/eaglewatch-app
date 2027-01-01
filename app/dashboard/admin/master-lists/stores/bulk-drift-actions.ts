'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { matchIdofHours, restoreIdofHours } from '@/app/dashboard/admin/clients/detachments/[id]/idofs/actions'
import type { IdofHoursLine, IdofHoursUndo } from '@/app/dashboard/admin/clients/detachments/[id]/idofs/idof-hours-change'
import { saveDutyShift } from './duty-actions'
import { addHoursToTime } from './duty-utils'

const SHARED_LINE_CONFLICT =
  'Day and night share an IDOF line but need different hours. Nothing was changed. Correct the hours by hand on the line.'

export interface BulkResolveItem {
  detachmentId: string
  shift: 'ds' | 'ns'
  lines?: IdofHoursLine[]       // direction 'idof' — the contributing rows as shown
  newHours: number             // 'idof' → set IDOF to the window hours; 'window' → set window to the IDOF hours
  windowStart?: string | null  // direction 'window' — kept; end = start + newHours
}

/**
 * Resolve many drifting store-shifts at once. Admin-only for BOTH directions
 * (bulk is an admin tool — it can rewrite many signed IDOF records). Each item
 * reuses the Phase-3 core so every write is individually audited:
 *   - direction 'idof'   → matchIdofHours (per-row idof.hours_match audit + tier-crossing notify)
 *   - direction 'window' → saveDutyShift  (detachment_shift_audit trigger)
 * Continues past per-item failures and reports them (no redirect; modal stays open).
 */
export async function bulkResolveDrift(input: {
  direction: 'idof' | 'window'
  reason?: string
  /** direction 'idof' — the date the new hours start on, one for the whole run. */
  fromDate?: string
  items: BulkResolveItem[]
}): Promise<{ ok?: true; updated?: number; failed?: { detachmentId: string; shift: 'ds' | 'ns'; error: string }[]; undo?: UndoIdofItem[]; error?: string }> {
  await requireAdmin()
  // Key is 'master-lists', not the calling page's section: these exports write
  // the same detachments.duty_* columns as saveDutyShift, and the key follows
  // the DATA (design doc §2 decisions 3–4). Re-keying back to 'clients' per the
  // #890 page-key ruling would reopen a working bypass of the master-lists gate.
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) return { error: 'You do not have permission to resolve drift in bulk.' }

  const { direction, items, reason, fromDate } = input
  if (!items?.length) return { error: 'No drifting shifts selected.' }

  let updated = 0
  // `shift` is included so the client can filter the Undo list to ONLY the
  // store-shifts that actually succeeded (a partial failure shouldn't inflate
  // the "Reverted N" count).
  const failed: { detachmentId: string; shift: 'ds' | 'ns'; error: string }[] = []
  const undo: UndoIdofItem[] = []
  // Lines this run already changed, with the hours they got. A line covering day and night sits in both of a store's
  // items: sending it again as first shown would be refused as stale.
  const done = new Map<string, number>()
  // A line two shifts share has one hours value: two different targets cannot both be met, so neither is sent.
  const target = new Map<string, number>()
  const conflicted = new Set<string>()
  if (direction === 'idof') {
    for (const item of items) {
      for (const l of item.lines ?? []) {
        if ((target.get(l.id) ?? item.newHours) !== item.newHours) conflicted.add(l.id)
        target.set(l.id, item.newHours)
      }
    }
  }

  for (const item of items) {
    try {
      if (direction === 'idof') {
        const shown = item.lines ?? []
        if (shown.some((l) => conflicted.has(l.id))) {
          failed.push({ detachmentId: item.detachmentId, shift: item.shift, error: SHARED_LINE_CONFLICT })
          continue
        }
        const lines = shown.filter((l) => done.get(l.id) !== item.newHours)
        if (shown.length && !lines.length) { updated += 1; continue } // the other shift already set every line
        const res = await matchIdofHours({
          detachmentId: item.detachmentId, shift: item.shift,
          lines, fromDate: fromDate ?? '', newHours: item.newHours, reason,
          // revalidate:false — BulkResolveDrift router.refresh()es once after the batch (one render per click).
          revalidate: false,
        })
        if (res.error) { failed.push({ detachmentId: item.detachmentId, shift: item.shift, error: res.error }); continue }
        if (res.undo) {
          for (const l of res.undo.lines) done.set(l.id, item.newHours)
          undo.push({ detachmentId: item.detachmentId, shift: item.shift, undo: res.undo })
        }
      } else {
        if (!item.windowStart) {
          failed.push({ detachmentId: item.detachmentId, shift: item.shift, error: 'No duty-window start to adjust.' }); continue
        }
        const newEnd = addHoursToTime(item.windowStart, item.newHours)
        // revalidate:false — BulkResolveDrift router.refresh()es once after the batch (one render per click).
        await saveDutyShift(item.detachmentId, item.shift, item.windowStart, newEnd, { reconciled: true, revalidate: false })
      }
      updated += 1
    } catch (e) {
      // The modal lists the IDOF direction's reasons, so a thrown message must not reach it (it can carry database text).
      const error = direction === 'idof' ? 'Could not update the IDOF. Reload the page and try again.' : (e as Error).message || 'Write failed.'
      failed.push({ detachmentId: item.detachmentId, shift: item.shift, error })
    }
  }

  return { ok: true, updated, failed, ...(undo.length ? { undo } : {}) }
}

export interface UndoWindowItem {
  detachmentId: string
  shift: 'ds' | 'ns'
  start: string | null  // the prior window start to restore
  end: string | null    // the prior window end (= start + the original drift hours)
}

/**
 * Undo a WINDOW-direction bulk resolve: restore each shift's prior duty window
 * and clear the reconciliation stamp (the resolve no longer stands). Admin-only.
 * Only the 'window' direction is undoable from the toast — the 'idof' direction
 * rewrites SIGNED records and is reverted deliberately, not via a transient undo.
 * Each restore fires the detachment_shift_audit trigger (the undo is audited).
 */
export async function undoBulkResolveDrift(input: {
  items: UndoWindowItem[]
}): Promise<{ ok?: true; reverted?: number; error?: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) return { error: 'You do not have permission to undo.' }

  const { items } = input
  if (!items?.length) return { error: 'Nothing to undo.' }

  const supabase = await createClient()
  let reverted = 0
  for (const it of items) {
    const payload: Record<string, string | null> = it.shift === 'ds'
      ? { duty_ds_start: it.start, duty_ds_end: it.end }
      : { duty_ns_start: it.start, duty_ns_end: it.end }
    payload.drift_reconciled_at = null
    payload.drift_reconciled_by = null
    const { error } = await supabase.from('detachments').update(payload as never).eq('id', it.detachmentId)
    if (error) continue
    reverted += 1
  }

  // no revalidatePath — BulkResolveDrift.doUndoWindow router.refresh()es (one render per click).
  return { ok: true, reverted }
}

export interface UndoIdofItem {
  detachmentId: string
  shift: 'ds' | 'ns'
  undo: IdofHoursUndo           // what the resolve returned for this store-shift
}

/**
 * Undo an IDOF-direction bulk resolve: take back each store-shift's dated hours
 * change (via restoreIdofHours, which re-audits + clears the stamp). Admin-only. Continues past per-item failures and reports them. Unlike
 * the window undo, this is reached only after a deliberate in-modal confirm —
 * it rewrites signed records.
 */
export async function undoMatchIdofHours(input: {
  items: UndoIdofItem[]
  reason?: string
}): Promise<{ ok?: true; reverted?: number; failed?: { detachmentId: string; shift: 'ds' | 'ns'; error: string }[]; error?: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) return { error: 'You do not have permission to undo.' }

  const { items, reason } = input
  if (!items?.length) return { error: 'Nothing to undo.' }

  let reverted = 0
  const failed: { detachmentId: string; shift: 'ds' | 'ns'; error: string }[] = []
  for (const it of items) {
    // revalidate:false — BulkResolveDrift.doUndoIdof router.refresh()es (one render per click).
    const res = await restoreIdofHours({ detachmentId: it.detachmentId, shift: it.shift, undo: it.undo, reason, revalidate: false })
    if (res.error) { failed.push({ detachmentId: it.detachmentId, shift: it.shift, error: res.error }); continue }
    reverted += 1
  }
  return { ok: true, reverted, failed }
}

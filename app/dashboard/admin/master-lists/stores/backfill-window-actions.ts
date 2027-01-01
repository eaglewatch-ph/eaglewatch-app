'use server'

import { dutyWindowError, DUTY_WINDOW_MAX_MESSAGE } from './duty-utils'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import {
  planBackfill,
  validateBackfillItems,
  type BackfillCurrent,
  type BackfillItem,
} from '@/lib/store-shifts/backfill'

const MAX_SITES = 500

export interface BackfillWindowInput {
  detId: string
  dsStart?: string
  dsEnd?: string
  nsStart?: string
  nsEnd?: string
}

export interface BackfillInput {
  items: BackfillWindowInput[]
  dayOnly: boolean
  revalidate?: string
}

export interface BackfillResult {
  ok: true
  applied: number
  skipped: number
  failed: { id: string; error: string }[]
  undo?: { token: string; label: string }
}

export interface BackfillError {
  ok: false
  error: string
}

/**
 * Admin-only bulk backfill of detachment duty windows. Fills a shift's window
 * ONLY when BOTH its start and end columns are currently null — planBackfill
 * (lib/store-shifts/backfill.ts) is re-run here against a fresh server-side
 * read, so a stale client selection can never overwrite an existing window.
 * Each site carries its OWN target window (per-site editable, e.g. varying
 * McDonald's store hours); the uniform case is a UI-level convenience that
 * just sends the same window for every item. Optional NS pair per item
 * (ignored when dayOnly). Rate-limited, audited (ids/counts only — no PII),
 * undoable via undoBackfillDutyWindows, revalidates the caller's route.
 * The write itself is compare-and-set: each UPDATE also requires the columns it
 * writes to still be NULL, so a window set between the read and the write is
 * counted as skipped instead of being overwritten. NO migration.
 */
export const backfillDutyWindows = withRateLimit(
  null,
  async (
    _user: { id: string },
    input: BackfillInput,
  ): Promise<BackfillResult | BackfillError> => {
    await requireAdmin()
    // Key is 'master-lists', not the calling page's section: these exports write
    // the same detachments.duty_* columns as saveDutyShift, and the key follows
    // the DATA (design doc §2 decisions 3–4). Re-keying back to 'clients' per the
    // #890 page-key ruling would reopen a working bypass of the master-lists gate.
    const gate = await requireSectionEdit('master-lists')
    if (!gate.ok) return { ok: false, error: gate.error }

    const items = input.items ?? []
    if (items.length === 0) return { ok: false, error: 'No sites selected.' }
    if (items.length > MAX_SITES) {
      return { ok: false, error: `Too many sites (max ${MAX_SITES}).` }
    }
    const invalid = validateBackfillItems(items, input.dayOnly)
    if (invalid) return { ok: false, error: invalid }
    // 12 h cap (owner rule 2026-12-04): a derived window longer than 12 h (or start = end) is never written.
    // The whole batch is refused; the message names every offending store and shift so the admin can fix the row.
    const overCap: { detId: string; shift: string }[] = []
    for (const it of items) {
      if (dutyWindowError(it.dsStart, it.dsEnd)) overCap.push({ detId: it.detId, shift: 'DS' })
      if (!input.dayOnly && dutyWindowError(it.nsStart, it.nsEnd)) overCap.push({ detId: it.detId, shift: 'NS' })
    }
    if (overCap.length > 0) {
      const supabase = await createClient()
      const named = await selectInChunks([...new Set(overCap.map((o) => o.detId))], (chunk) =>
        supabase.from('detachments').select('id, name').in('id', chunk),
      )
      const nameById = new Map(named.map((r) => [r.id, r.name]))
      const list = overCap.map((o) => `${nameById.get(o.detId) ?? o.detId} (${o.shift})`).join(', ')
      return { ok: false, error: `${DUTY_WINDOW_MAX_MESSAGE}: ${list}` }
    }

    // Dedup by detId — last-write-wins for the window if a caller somehow
    // sends the same site twice.
    const windowByDetId = new Map<string, BackfillWindowInput>()
    for (const it of items) windowByDetId.set(it.detId, it)
    const detIds = [...windowByDetId.keys()]

    const supabase = await createClient()

    const current = await selectInChunks<BackfillCurrent>(detIds, (chunk) =>
      supabase
        .from('detachments')
        .select('id, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .in('id', chunk) as any,
    )

    // Join each re-read current row to its client-supplied window; drop any
    // re-read row without a matching client item (shouldn't happen — we just
    // asked for exactly these ids) and ignore any client item whose detId
    // wasn't found in the DB.
    const planItems: BackfillItem[] = current.flatMap((c) => {
      const w = windowByDetId.get(c.id)
      if (!w) return []
      return [{
        current: c,
        window: { dsStart: w.dsStart, dsEnd: w.dsEnd, nsStart: w.nsStart, nsEnd: w.nsEnd },
      }]
    })

    const plan = planBackfill(planItems, input.dayOnly)

    const applied: string[] = []
    // The WRITTEN values per applied site — what the undo must still find in place.
    const writtenMap: Record<string, Record<string, string>> = {}
    const failed: { id: string; error: string }[] = []
    let casMisses = 0

    for (const u of plan.updates) {
      // Compare-and-set: only write while every column in the payload is still NULL.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      // pii-read: open-columns — the compare-and-set columns are duty window columns only
      let upd = (supabase.from('detachments') as any).update(u.payload).eq('id', u.id)
      for (const key of Object.keys(u.payload)) upd = upd.is(key, null)
      const { data: hit, error } = await upd.select('id')
      if (error) {
        failed.push({ id: u.id, error: error.message })
        continue
      }
      if (!hit?.length) {
        // Set by someone else between our read and this write (or RLS / row gone): not ours to undo.
        casMisses++
        continue
      }
      applied.push(u.id)
      writtenMap[u.id] = u.payload
    }
    const skipped = plan.skipped.length + casMisses

    await logAuditEvent({
      action: AUDIT_ACTIONS.detachment.backfill_windows,
      resourceType: 'detachment',
      metadata: {
        count: applied.length,
        skipped,
        ids: applied,
        // Columns of the sites actually written — not of every planned update (CAS-skipped sites wrote nothing).
        fields: [...new Set(Object.values(writtenMap).flatMap((cols) => Object.keys(cols)))],
      },
    })

    if (input.revalidate) revalidatePath(input.revalidate)

    return {
      ok: true,
      applied: applied.length,
      skipped,
      failed,
      undo: applied.length
        ? {
            token: JSON.stringify({ v: 2, sites: writtenMap }),
            label: `Undo backfill of ${applied.length} site${applied.length === 1 ? '' : 's'}`,
          }
        : undefined,
    }
  },
)

const UNDO_COLUMNS = new Set(['duty_ds_start', 'duty_ds_end', 'duty_ns_start', 'duty_ns_end'])
const UNDO_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

/** Parse + validate a v2 undo token ({ v: 2, sites: { [detId]: { column: 'HH:MM' } } }).
 *  Returns null for anything else — never throws. */
function parseUndoToken(token: unknown): Record<string, Record<string, string>> | null {
  let t: unknown
  try { t = JSON.parse(typeof token === 'string' ? token : '') } catch { return null }
  if (!t || typeof t !== 'object') return null
  const { v, sites } = t as { v?: unknown; sites?: unknown }
  if (v !== 2 || !sites || typeof sites !== 'object' || Array.isArray(sites)) return null
  const entries = Object.entries(sites as Record<string, unknown>)
  if (entries.length === 0 || entries.length > MAX_SITES) return null
  for (const [, cols] of entries) {
    if (!cols || typeof cols !== 'object' || Array.isArray(cols)) return null
    const keys = Object.entries(cols as Record<string, unknown>)
    if (keys.length === 0) return null
    for (const [k, val] of keys) {
      if (!UNDO_COLUMNS.has(k) || typeof val !== 'string' || !UNDO_TIME_RE.test(val)) return null
    }
  }
  return sites as Record<string, Record<string, string>>
}

/**
 * Undo a duty-window backfill. Admin-only. No-clobber: the token carries the
 * values the backfill WROTE, and a site's columns are nulled only while they
 * still equal those values; if anyone changed them since, that site is skipped
 * (counted in `skipped`) and left exactly as the other person set it.
 */
export const undoBackfillDutyWindows = withRateLimit(
  null,
  async (
    _user: { id: string },
    args: { token: string; revalidate?: string },
  ): Promise<BackfillResult | BackfillError> => {
    await requireAdmin()
    const gate = await requireSectionEdit('master-lists')
    if (!gate.ok) return { ok: false, error: gate.error }

    const sites = parseUndoToken(args?.token)
    if (!sites) return { ok: false, error: 'Invalid undo token.' }

    const supabase = await createClient()
    const applied: string[] = []
    const failed: { id: string; error: string }[] = []
    let skipped = 0

    for (const [id, written] of Object.entries(sites)) {
      // Null each written column only while it still holds the written value
      // (Postgres compares the `time` column to 'HH:MM' as HH:MM:00, so .eq is exact).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      // pii-read: open-columns — the compare-and-set columns are duty window columns only
      let upd = (supabase.from('detachments') as any)
        .update(Object.fromEntries(Object.keys(written).map((k) => [k, null])))
        .eq('id', id)
      for (const [k, val] of Object.entries(written)) upd = upd.eq(k, val)
      const { data: hit, error } = await upd.select('id')
      if (error) {
        failed.push({ id, error: error.message })
        continue
      }
      if (!hit?.length) {
        skipped++
        continue
      }
      applied.push(id)
    }

    await logAuditEvent({
      action: AUDIT_ACTIONS.detachment.backfill_windows_undo,
      resourceType: 'detachment',
      metadata: { count: applied.length, skipped, ids: applied },
    })

    if (args.revalidate) revalidatePath(args.revalidate)

    return { ok: true, applied: applied.length, skipped, failed }
  },
)

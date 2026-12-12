'use server'

// Per-detachment 201 backlog targets — set one, clear one, seed all from the
// current backlog, or apply a pasted CSV (§3e item 2).
//
// GATE — requireAdminSectionEdit('deployment', …), which IS the required
// pairing: it calls requireSectionEdit('deployment') and then asserts admin
// tier. requireSectionEdit alone returns {ok:true} for every non-admin (it
// exists to narrow ADMINS by classification), and doc201_detachment_targets'
// RLS is admin-only, so a supervisor reaching a role-less gate would fail at
// RLS with a misleading "could not save" instead of an honest denial.
//
// The section key is `deployment` — the section the CALLING PAGE lives under
// (#890: keys track the calling page, not the table).
//
// Writes go through the caller's own server client, never the service-role one
// the READERS use: the readers are deliberately widened so the Target rows
// render for everyone, but the writes must stay inside admin RLS.

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { todayPHT } from '@/lib/datetime/pht'
import {
  DOC201_BACKLOG_TARGET_MAX, isMonthKey, parseTargetValue,
} from '@/lib/doc201/backlog-target'
import {
  parseTargetCsv, seedTargetsFromBacklog, type SeededTarget,
} from '@/lib/doc201/detachment-targets'

const TARGETS_PATH = '/dashboard/admin/deployment/expiring-files/targets'
const OVERVIEW_PATH = '/dashboard/admin/deployment/expiring-files'

export type TargetsResult = { ok?: true; error?: string; message?: string }

/** One shared gate + rate limit for every write below — same shape as the
 *  company-wide target actions. */
async function guard(what: string) {
  const auth = await requireAdminSectionEdit('deployment', what)
  if (!auth.ok) return { error: auth.error } as const
  const limit = await gate('default_server_action', `user:${auth.access.userId}`, {
    userId: auth.access.userId,
    resourceType: 'doc201_detachment_targets',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message } as const
  return { userId: auth.access.userId } as const
}

/** Upsert a batch of targets and revalidate. Chunked at 200 rows/request: the
 *  seed path writes one row per detachment (~244 today) and a single upsert
 *  body that large is a needless cliff to sit next to. */
async function writeTargets(rows: SeededTarget[], userId: string): Promise<string | null> {
  if (rows.length === 0) return null
  const supabase = await createClient()
  const now = new Date().toISOString()
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200).map((r) => ({
      detachment_id: r.detachmentId,
      target_value: r.value,
      target_month: r.month,
      updated_at: now,
      updated_by: userId,
    }))
    const { error } = await (supabase as any)
      .from('doc201_detachment_targets')
      .upsert(chunk, { onConflict: 'detachment_id' })
    if (error) return error.message
  }
  return null
}

/** Set (or replace) ONE detachment's target. */
export async function saveDetachmentTarget(
  _prev: TargetsResult,
  formData: FormData,
): Promise<TargetsResult> {
  const g = await guard('set a per-detachment 201 backlog target')
  if ('error' in g) return { error: g.error }

  const detachmentId = String(formData.get('detachment_id') ?? '').trim()
  if (!detachmentId) return { error: 'Pick a detachment.' }
  const value = parseTargetValue(formData.get('target_value') as string | null)
  if (value == null) {
    return { error: `Enter a whole number between 0 and ${DOC201_BACKLOG_TARGET_MAX.toLocaleString('en-PH')}.` }
  }
  const month = String(formData.get('target_month') ?? '').trim()
  if (!isMonthKey(month)) return { error: 'Pick the month to reach it by.' }

  const err = await writeTargets([{ detachmentId, value, month }], g.userId)
  if (err) return { error: err }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'doc201_detachment_targets',
    resourceId: detachmentId,
    metadata: { scope: 'doc201_detachment_target', value, month },
  })
  revalidatePath(TARGETS_PATH)
  revalidatePath(OVERVIEW_PATH)
  return { ok: true, message: 'Target saved.' }
}

/** Remove ONE detachment's target. A first-class action rather than "set it to
 *  0": 0 is a legitimate target, so it can't double as "none". */
export async function clearDetachmentTarget(detachmentId: string): Promise<TargetsResult> {
  const g = await guard('clear a per-detachment 201 backlog target')
  if ('error' in g) return { error: g.error }
  if (!detachmentId) return { error: 'Pick a detachment.' }

  const supabase = await createClient()
  const { error } = await (supabase as any)
    .from('doc201_detachment_targets')
    .delete()
    .eq('detachment_id', detachmentId)
  if (error) return { error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'doc201_detachment_targets',
    resourceId: detachmentId,
    metadata: { scope: 'doc201_detachment_target', cleared: true },
  })
  revalidatePath(TARGETS_PATH)
  revalidatePath(OVERVIEW_PATH)
  return { ok: true, message: 'Target cleared.' }
}

/**
 * Seed every site's target from its CURRENT backlog: "cut each site's backlog
 * by N% by <month>".
 *
 * Setting 244 numbers by hand is nobody's afternoon, which is exactly why the
 * feature needs this. The backlog is re-read here from
 * `doc201_expired_by_detachment` rather than trusted from the client — a stale
 * page would otherwise seed targets against numbers that have since moved.
 *
 * `overwrite: false` (the default) leaves sites that already have a target
 * alone, so a second seed cannot silently discard hand-tuned numbers.
 */
export async function seedDetachmentTargets(
  _prev: TargetsResult,
  formData: FormData,
): Promise<TargetsResult> {
  const g = await guard('seed per-detachment 201 backlog targets')
  if ('error' in g) return { error: g.error }

  const cut = Number(String(formData.get('cut_percent') ?? '').trim())
  const month = String(formData.get('target_month') ?? '').trim()
  const overwrite = formData.get('overwrite') === 'on'
  if (!Number.isFinite(cut) || cut <= 0 || cut >= 100) {
    return { error: 'Pick a cut between 1% and 99%.' }
  }
  if (!isMonthKey(month)) return { error: 'Pick the month to reach it by.' }

  const supabase = await createClient()
  const { data: ranked, error: rpcErr } = await (supabase as any)
    .rpc('doc201_expired_by_detachment', { p_today: todayPHT() })
  if (rpcErr) return { error: `Couldn't read the current backlog: ${rpcErr.message}` }

  const sites = ((ranked ?? []) as any[])
    .filter((r) => r.detachment_id)
    .map((r) => ({ detachmentId: r.detachment_id as string, backlog: Number(r.expired_docs) }))
  let rows = seedTargetsFromBacklog(sites, cut, month)
  if (rows.length === 0) return { error: 'No detachment has a backlog to cut.' }

  let skipped = 0
  if (!overwrite) {
    const { data: existing } = await (supabase as any)
      .from('doc201_detachment_targets').select('detachment_id')
    const have = new Set(((existing ?? []) as any[]).map((r) => r.detachment_id))
    const before = rows.length
    rows = rows.filter((r) => !have.has(r.detachmentId))
    skipped = before - rows.length
  }
  if (rows.length === 0) {
    return { ok: true, message: `Nothing to seed — all ${skipped} sites with a backlog already have a target.` }
  }

  const err = await writeTargets(rows, g.userId)
  if (err) return { error: err }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'doc201_detachment_targets',
    metadata: { scope: 'doc201_detachment_target_seed', cut, month, written: rows.length, skipped, overwrite },
  })
  revalidatePath(TARGETS_PATH)
  revalidatePath(OVERVIEW_PATH)
  return {
    ok: true,
    message: `Seeded ${rows.length} target${rows.length === 1 ? '' : 's'} at a ${cut}% cut by ${month}` +
      (skipped > 0 ? ` · left ${skipped} existing target${skipped === 1 ? '' : 's'} alone` : ''),
  }
}

/**
 * Apply a pasted CSV — the round-trip half of the export on the same page.
 *
 * Rejects the WHOLE paste when any line is malformed rather than applying the
 * good ones: a half-applied bulk edit the owner cannot see is worse than a
 * rejected one, and the parser reports every bad line at once so one round of
 * fixing is enough.
 */
export async function importDetachmentTargetsCsv(
  _prev: TargetsResult,
  formData: FormData,
): Promise<TargetsResult> {
  const g = await guard('import per-detachment 201 backlog targets')
  if ('error' in g) return { error: g.error }

  const text = String(formData.get('csv') ?? '')
  const fallbackMonth = String(formData.get('target_month') ?? '').trim()
  if (!isMonthKey(fallbackMonth)) return { error: 'Pick the month to apply to rows with no month column.' }

  const { rows, errors } = parseTargetCsv(text, fallbackMonth)
  if (errors.length > 0) {
    const head = errors.slice(0, 3).map((e) => `line ${e.line}: ${e.reason}`).join(' · ')
    return { error: `${errors.length} problem${errors.length === 1 ? '' : 's'} — ${head}${errors.length > 3 ? ' …' : ''}` }
  }
  if (rows.length === 0) return { error: 'No rows with a target value.' }

  const err = await writeTargets(rows, g.userId)
  if (err) return { error: err }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'doc201_detachment_targets',
    metadata: { scope: 'doc201_detachment_target_csv', written: rows.length },
  })
  revalidatePath(TARGETS_PATH)
  revalidatePath(OVERVIEW_PATH)
  return { ok: true, message: `Applied ${rows.length} target${rows.length === 1 ? '' : 's'}.` }
}

/** Remove every per-detachment target. Confirmed in the UI; the company-wide
 *  target is untouched. */
export async function clearAllDetachmentTargets(): Promise<TargetsResult> {
  const g = await guard('clear all per-detachment 201 backlog targets')
  if ('error' in g) return { error: g.error }

  const supabase = await createClient()
  // PostgREST refuses an unfiltered DELETE; `target_value >= 0` is the CHECK
  // constraint, so it matches every row by construction.
  const { error } = await (supabase as any)
    .from('doc201_detachment_targets').delete().gte('target_value', 0)
  if (error) return { error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'doc201_detachment_targets',
    metadata: { scope: 'doc201_detachment_target', clearedAll: true },
  })
  revalidatePath(TARGETS_PATH)
  revalidatePath(OVERVIEW_PATH)
  return { ok: true, message: 'All per-detachment targets cleared.' }
}

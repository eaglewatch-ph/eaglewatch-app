// lib/detachments/auto-close-run.ts
//
// The nightly job behind "auto-close stores whose authorized manhours have all ended"
// (docs/superpowers/plans/2026-11-10-auto-close-ended-stores.md, T3). Order matters:
//
//   0. probe       the closures table exists (the code can deploy before the migration is applied)
//   1. reconcile   ALWAYS, before the kill switch: finish the audit entry / admin notice of closures already
//                  committed (notified_at or audit_logged_at NULL). The kill switch stops NEW closures only.
//   1b. body check detachment_auto_close_body_version() >= 3, i.e. migration 20261122100100 replaced the function body (R9-F1:
//                  production holds the 20261110140000 body under the SAME name and arguments, with no writer-guard gate, no NOWAIT
//                  locks and no staffing re-check, and the kill switch defaults ON). Missing or older: close nothing, no RPC loop.
//   2. kill switch app_settings `detachment_auto_close_enabled`; a failed read or an unrecognised value makes no new closures
//   3. scan + RPC  loadEndedStores, then one auto_close_ended_detachment call per close item (the RPC re-checks
//                  every fact inside the closing transaction and may answer `held`)
//   4. deliver     after `closed`, the same deliverClosure() that reconcile uses writes the audit entry and the
//                  notice, stamping each column only on confirmed success
//   5. counts
//
// Logs: constant messages plus allowlisted ids (hard rule h14).

import { logAuditEventChecked, AUDIT_ACTIONS } from '@/lib/audit-log'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { MISSING_TABLE_CODES, hasCode } from '@/lib/deployment-stats/schema-errors'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { SYSTEM_ACTOR_EMAIL, SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { readAutoCloseEnabled } from './auto-close-settings'
import { checkBodyVersion, WRITER_GUARD_MISSING } from './auto-close-readiness'
import { loadEndedStores, AUTO_CLOSE_RPC_ONLY_HOLD_TEXT } from './auto-close'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = any

export const AUTO_CLOSE_NOTICE_KIND = 'detachment.auto_closed'
/** Unfinished closures retried per run; the rest wait for the next night. */
export const AUTO_CLOSE_RECONCILE_BATCH = 200

export type AutoCloseRunResult = {
  closed: number
  /** the RPC answered `held` (a fact changed since the scan), counted per hold key */
  heldAtCommit: Record<string, number>
  /** the scan found the store but a hold applied, counted per hold key */
  heldAtScan: Record<string, number>
  /** unfinished closures fully completed by the reconcile pass */
  reconciled: number
  errors: number
  degraded: boolean
  degradedDetail?: string
  skipped?: 'not_installed' | 'disabled'
}

type ClosureRow = {
  id: number
  detachment_id: string
  last_end: string
  previous_status: string | null
  batch_id: string | null
  notified_at: string | null
  audit_logged_at: string | null
}

const CLOSURE_COLUMNS = 'id, detachment_id, batch_id, previous_status, last_end, notified_at, audit_logged_at'

const DETAIL_NOT_INSTALLED = 'Auto-close tables are not installed yet.'
const DETAIL_NOT_UPGRADED = 'Auto-close function not upgraded (migration 20261122100100 not applied); no store was closed.'
const DETAIL_ERRORS = 'Auto-close finished with errors; some closures or notices will be retried tomorrow night.'
const DETAIL_WRITER_GUARD = AUTO_CLOSE_RPC_ONLY_HOLD_TEXT.writer_guard_missing
const DETAIL_SWITCH = 'The auto-close setting could not be read; no new stores were closed.'
const DETAIL_SWITCH_INVALID = 'The auto-close setting has an unrecognised value (use true or false); no new stores were closed.'

function bump(m: Record<string, number>, key: string): void {
  m[key] = (m[key] ?? 0) + 1
}

function noticeBody(name: string, lastEnd: string): string {
  return `${name}'s authorized manhours ended ${formatShortDatePHT(lastEnd, { year: true })} and no guards are posted there, so it was closed. If this is wrong, reopen it from the store page (Reactivate → it was a mistake).`
}

// ── Delivery: audit entry + admin notice for one closure (shared by reconcile and the fresh-close path) ──

async function stamp(sb: Sb, id: number, column: 'notified_at' | 'audit_logged_at'): Promise<boolean> {
  try {
    const { error } = await sb.from('detachment_auto_closures')
      .update({ [column]: new Date().toISOString() }).eq('id', id)
    if (error) {
      console.error('[auto-close] stamp failed', { closureId: id, error })
      return false
    }
    return true
  } catch (error) {
    console.error('[auto-close] stamp failed', { closureId: id, error })
    return false
  }
}

/** Audit entry: look first (an entry for this closure already exists -> success), else write it. */
async function deliverAudit(sb: Sb, row: ClosureRow): Promise<boolean> {
  try {
    const { data, error } = await sb.from('audit_log').select('id')
      .eq('action', AUDIT_ACTIONS.detachment.auto_closed).eq('resource_id', String(row.id)).limit(1)
    if (!error && Array.isArray(data) && data.length > 0) return true
    // A failed look is not fatal: a duplicate audit entry is harmless, a missing one is not.
  } catch { /* fall through to the write */ }
  return logAuditEventChecked({
    action: AUDIT_ACTIONS.detachment.auto_closed,
    actor: { id: SYSTEM_ACTOR_ID, email: SYSTEM_ACTOR_EMAIL, role: 'system' },
    resourceType: 'detachment_auto_closures',
    resourceId: String(row.id),
    metadata: {
      detachment_id: row.detachment_id,
      batch_id: row.batch_id,
      previous_status: row.previous_status,
      last_end: row.last_end,
    },
  })
}

/** Is there already a notice for this closure? null = the look itself failed. */
async function noticeExists(sb: Sb, closureId: number): Promise<boolean | null> {
  try {
    const { data, error } = await sb.from('admin_notifications').select('id')
      .eq('type', AUTO_CLOSE_NOTICE_KIND).eq('payload->>closure_id', String(closureId)).limit(1)
    if (error) return null
    return Array.isArray(data) && data.length > 0
  } catch {
    return null
  }
}

async function readStoreName(sb: Sb, detachmentId: string): Promise<string | null> {
  try {
    const { data, error } = await sb.from('detachments').select('name').eq('id', detachmentId).maybeSingle()
    if (error) return null
    return (data as { name: string | null } | null)?.name ?? 'This store'
  } catch {
    return null
  }
}

/**
 * Notice, enforced once per closure by the unique index on payload.closure_id:
 *  (a) look for an existing notice -> found = success, do not send;
 *  (b) else send; a delivered row, or a kind that is switched off (nothing expected), is success;
 *  (c) a null row id (includes the 23505 a concurrent run causes) -> look again; found = success.
 */
async function deliverNotice(sb: Sb, row: ClosureRow, name: string | null): Promise<boolean> {
  if ((await noticeExists(sb, row.id)) === true) return true
  const storeName = name ?? (await readStoreName(sb, row.detachment_id))
  if (storeName === null) return false
  let result: { inAppExpected: boolean; inAppRowId: string | null; emailSent?: boolean; emailFailed?: boolean }
  try {
    result = await notifyAdmins({
      allFailed: 'queue',
      type: AUTO_CLOSE_NOTICE_KIND,
      // Stable per closure: the next run re-sends the whole notice when the inbox row is missing, sharing one provider key with a queued copy.
      idempotencyBase: `${AUTO_CLOSE_NOTICE_KIND}:${row.id}`,
      priority: 'low',
      detachmentId: row.detachment_id,
      resourceType: 'detachment',
      resourceId: row.detachment_id,
      title: 'Store closed automatically',
      body: noticeBody(storeName, row.last_end),
      payload: { closure_id: String(row.id), detachment_id: row.detachment_id, last_end: row.last_end },
    })
  } catch (error) {
    console.error('[auto-close] notice failed', { closureId: row.id, error })
    return (await noticeExists(sb, row.id)) === true
  }
  if (result.inAppRowId !== null) return true
  // The kind is switched off, or email-only: nothing in-app to deliver. An email-only notice whose email nobody holds is still owed (#3196).
  if (!result.inAppExpected) return !result.emailFailed
  if ((await noticeExists(sb, row.id)) === true) return true
  // Inbox row missing but the email was handed off (sent, or only queued: the queue can still give up, so this is not "delivered"). Retry
  // the in-app leg alone, once, now: a whole-notice re-send would email again (a second email once the provider's 24 h dedup window has
  // passed). Still no row ⇒ the notice stays owed and the next run re-sends it under the same provider key.
  if (result.emailSent === true) {
    try {
      await notifyAdmins({
        allFailed: 'queue',
        type: AUTO_CLOSE_NOTICE_KIND,
        idempotencyBase: `${AUTO_CLOSE_NOTICE_KIND}:${row.id}`,
        priority: 'low',
        detachmentId: row.detachment_id,
        resourceType: 'detachment',
        resourceId: row.detachment_id,
        title: 'Store closed automatically',
        body: noticeBody(storeName, row.last_end),
        payload: { closure_id: String(row.id), detachment_id: row.detachment_id, last_end: row.last_end },
        restrictChannels: ['in_app'],
      })
    } catch (error) {
      console.error('[auto-close] in-app notice retry failed', { closureId: row.id, error })
    }
  }
  return (await noticeExists(sb, row.id)) === true
}

/** Finish whatever is still owed for one closure. Returns which halves are now confirmed done. */
async function deliverClosure(sb: Sb, row: ClosureRow, name: string | null): Promise<{ audit: boolean; notice: boolean }> {
  let audit = row.audit_logged_at !== null
  let notice = row.notified_at !== null
  if (!audit && (await deliverAudit(sb, row))) audit = await stamp(sb, row.id, 'audit_logged_at')
  if (!notice && (await deliverNotice(sb, row, name))) notice = await stamp(sb, row.id, 'notified_at')
  if (!audit || !notice) console.error('[auto-close] closure delivery incomplete', { closureId: row.id, detachmentId: row.detachment_id })
  return { audit, notice }
}

// ── Run ──────────────────────────────────────────────────────────────────────────────────────────

export async function runAutoClose(sb: Sb, today: string): Promise<AutoCloseRunResult> {
  const result: AutoCloseRunResult = {
    closed: 0, heldAtCommit: {}, heldAtScan: {}, reconciled: 0, errors: 0, degraded: false,
  }
  const fail = (): void => { result.errors += 1; result.degraded = true }

  // 0. installation probe
  try {
    const { error } = await sb.from('detachment_auto_closures').select('id').limit(1)
    if (error) {
      if (hasCode(error, MISSING_TABLE_CODES) || /does not exist/i.test(String((error as { message?: unknown }).message ?? ''))) {
        console.warn('[auto-close] closures table not installed; skipping', { table: 'detachment_auto_closures' })
        return { ...result, skipped: 'not_installed', degradedDetail: DETAIL_NOT_INSTALLED }
      }
      console.error('[auto-close] probe failed', { table: 'detachment_auto_closures', error })
      fail()
      result.degradedDetail = DETAIL_ERRORS
      return result
    }
  } catch (error) {
    console.error('[auto-close] probe failed', { table: 'detachment_auto_closures', error })
    fail()
    result.degradedDetail = DETAIL_ERRORS
    return result
  }

  // 1. reconcile, always (no age cutoff; oldest first; bounded)
  try {
    const { data, error } = await sb.from('detachment_auto_closures').select(CLOSURE_COLUMNS)
      .or('notified_at.is.null,audit_logged_at.is.null')
      .order('id', { ascending: true }).limit(AUTO_CLOSE_RECONCILE_BATCH)
    if (error) throw error
    for (const row of (data ?? []) as ClosureRow[]) {
      const done = await deliverClosure(sb, row, null)
      if (done.audit && done.notice) result.reconciled += 1
      else fail()
    }
  } catch (error) {
    console.error('[auto-close] reconcile failed', { error })
    fail()
  }

  // 1b. the installed function body must be the one with the writer-guard gate, the NOWAIT locks and the staffing re-check (R9-F1)
  // (the check itself is shared with the Anomalies card: auto-close-readiness.ts)
  const body = await checkBodyVersion(sb)
  if (body === 'not_upgraded') {
    return { ...result, skipped: 'not_installed', errors: result.errors + 1, degraded: true, degradedDetail: DETAIL_NOT_UPGRADED }
  }
  if (body === 'error') {
    fail()
    result.degradedDetail = DETAIL_ERRORS
    return result
  }

  // 2. kill switch: stops NEW closures only
  const setting = await readAutoCloseEnabled(sb)
  if (!setting.ok) {
    result.degraded = true
    result.errors += 1
    result.degradedDetail = setting.reason === 'invalid' ? DETAIL_SWITCH_INVALID : DETAIL_SWITCH
    return result
  }
  if (!setting.enabled) {
    result.skipped = 'disabled'
    if (result.degraded) result.degradedDetail = DETAIL_ERRORS
    return result
  }

  // 3. scan, then one RPC per close item (a read failure here throws: the job could not do its main work)
  const { close, held } = await loadEndedStores(sb, today)
  for (const h of held) bump(result.heldAtScan, h.reason)

  let writerGuardMissing = false
  for (const item of close) {
    let outcome: { outcome?: string; hold_key?: string | null; batch_id?: string | null } | null = null
    try {
      const { data, error } = await sb.rpc('auto_close_ended_detachment', { p_id: item.id, p_expected_last_end: item.lastEnd })
      if (error) throw error
      outcome = Array.isArray(data) ? (data[0] ?? null) : null
    } catch (error) {
      console.error('[auto-close] close call failed', { detachmentId: item.id, error })
      fail()
      continue
    }
    if (outcome?.outcome === 'held') {
      bump(result.heldAtCommit, outcome.hold_key ?? 'unknown')
      if (outcome.hold_key === WRITER_GUARD_MISSING) {
        // It holds every candidate alike: stop here, count it once and report the run as degraded (one cron-health line, not N holds).
        console.warn('[auto-close] writer guard not installed; stopping the run', { detachmentId: item.id })
        writerGuardMissing = true
        result.errors += 1
        result.degraded = true
        break
      }
      continue
    }
    if (outcome?.outcome !== 'closed') {
      console.error('[auto-close] close call returned no outcome', { detachmentId: item.id })
      fail()
      continue
    }
    result.closed += 1

    // 4. deliver through the same path reconcile uses
    const batchId = outcome.batch_id ?? null
    let row: ClosureRow | null = null
    try {
      let q = sb.from('detachment_auto_closures').select(CLOSURE_COLUMNS).eq('detachment_id', item.id)
      q = batchId === null ? q.is('batch_id', null) : q.eq('batch_id', batchId)
      const { data, error } = await q.order('id', { ascending: false }).limit(1)
      if (error) throw error
      row = ((data ?? []) as ClosureRow[])[0] ?? null
    } catch (error) {
      console.error('[auto-close] closure row read failed', { detachmentId: item.id, error })
    }
    if (!row) {
      // Closed but unreadable right now: the next run's reconcile finishes it.
      fail()
      continue
    }
    const done = await deliverClosure(sb, row, item.name)
    if (!done.audit || !done.notice) fail()
  }

  if (writerGuardMissing) result.degradedDetail = DETAIL_WRITER_GUARD
  else if (result.degraded) result.degradedDetail = DETAIL_ERRORS
  return result
}

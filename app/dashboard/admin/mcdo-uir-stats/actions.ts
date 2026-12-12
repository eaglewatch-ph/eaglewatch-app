'use server'

// Admin "McDo UIR Stats" page writes (plan Task 13). Every export: admin tier + `requireSectionEdit('reports-admin')`
// (`requireAdminSectionEdit` is both; a denial throws, h13), then a service-role write (the send tables have no session
// grants), then `logAuditEvent`. Results are `{ ok, data } | { error }`; failures show a fixed sentence, never exception text.
// Nothing here sends to McDo: the sender does. Test sends go to the EagleWatch test form only (test-send.ts).
// Logs: constant messages + ids/enums only (h14); form addresses and ids are never logged or audited.

import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent } from '@/lib/audit-log'
import { gate } from '@/lib/rate-limit/wrap'
import { todayPHT } from '@/lib/datetime/pht'
import { colourOfType, definitionFingerprint, resolveQuestions } from '@/lib/mcdo-form/definition'
import { fetchFormDefinition } from '@/lib/mcdo-form/forms-client'
import { applyImport } from '@/lib/mcdo-form/import/apply'
import { MAX_IMPORT_ROWS, validateChunk, type ImportSummary } from '@/lib/mcdo-form/import/chunks'
import { applyLoose, previewLoose, undoLooseLinks, type LooseApplyCounts, type LooseError, type LooseUndoCounts } from '@/lib/mcdo-form/import/loose'
import type { LoosePreviewView } from '@/lib/mcdo-form/import/loose-view'
import { mcdoTargetConfig, validateTestFormUrl } from '@/lib/mcdo-form/targets'
import { MCDO_COLOURS, type FormDefinition, type McdoColour } from '@/lib/mcdo-form/types'
import { diffDefinitions } from './definition-diff'
import { runTestSend, FORM_URL_MESSAGES } from './test-send'
import { paceProblem, type PaceInput } from './validate'
import type { FormRefreshData, McdoResult, TestSendData } from './types'

// revalidated as a layout so every tab (Overview, Progress, Held, Settings, Alerts) refreshes, not only the Overview
const PAGE = '/dashboard/admin/mcdo-uir-stats'
const SECTION = 'reports-admin'
const WHAT = 'manage McDo UIR Stats'
const RETRY = 'Could not save that. Reload and try again.'
/** Postgres deadlock_detected. */
const DEADLOCK = '40P01'
const SAVE_DEADLOCK_RETRIES = 2
const NOT_LIVE = 'Sending to McDo can only be switched on from the live app (Production), not from here.'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): Row => createAdminClient() as any

/** Admin writes are rare; this only stops a runaway client loop. */
async function rateLimited(userId: string): Promise<{ error: string } | null> {
  const r = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'mcdo_form_settings' })
  return r.allowed ? null : { error: 'You are doing that too quickly. Wait a moment and try again.' }
}

const fail = (error: string): { error: string } => ({ error })
const done = <T,>(data: T): { ok: true; data: T } => ({ ok: true, data })

async function readSettings(admin: Row): Promise<Row | null> {
  const { data, error } = await admin.from('mcdo_form_settings').select('*').eq('id', true).maybeSingle()
  if (error) {
    console.error('[mcdo-uir-stats] settings read failed', { code: error.code })
    return null
  }
  return data ?? null
}

async function readTarget(admin: Row, target: 'test' | 'mcdo'): Promise<Row | null> {
  const { data, error } = await admin.from('mcdo_form_targets').select('*').eq('target', target).maybeSingle()
  if (error) {
    console.error('[mcdo-uir-stats] target read failed', { code: error.code })
    return null
  }
  return data ?? null
}

/** Update the singleton settings row; false when the write failed (logged with the code only). */
async function writeSettings(admin: Row, userId: string, patch: Row): Promise<boolean> {
  const { error } = await admin
    .from('mcdo_form_settings')
    .update({ ...patch, updated_by: userId, updated_at: new Date().toISOString() })
    .eq('id', true)
  if (error) console.error('[mcdo-uir-stats] settings write failed', { code: error.code })
  return !error
}

/**
 * Compare-and-set variant: the update applies only where every `onlyIf` column still holds the given value. 'lost' = no row
 * matched any more (another request got there first); 'failed' = the write errored. Not a lock: the loser is told to retry.
 */
async function writeSettingsIf(admin: Row, userId: string, patch: Row, onlyIf: Row): Promise<'ok' | 'lost' | 'failed'> {
  let q = admin
    .from('mcdo_form_settings')
    .update({ ...patch, updated_by: userId, updated_at: new Date().toISOString() })
    .eq('id', true)
  for (const [col, val] of Object.entries(onlyIf)) q = q.eq(col, val)
  const { data, error } = await q.select('id')
  if (error) {
    console.error('[mcdo-uir-stats] settings write failed', { code: error.code })
    return 'failed'
  }
  return Array.isArray(data) && data.length > 0 ? 'ok' : 'lost'
}

const audit = (action: string, metadata: Record<string, unknown> = {}) =>
  logAuditEvent({ action: `mcdo_form.${action}`, resourceType: 'mcdo_form_settings', metadata })

/** Rows a switch-on may re-lane: not sent, not in flight, not parked as a duplicate / uncertain. */
const MOVABLE_STATES = ['received', 'held', 'skipped_repeat', 'awaiting_ai', 'queued', 'failed']

/** Unlocked `lane = 'new'` rows created before the new lane was (re)switched on belong to the backlog. */
async function moveNewLaneToBacklog(admin: Row, userId: string, beforeIso: string): Promise<{ moved: number; complete: boolean }> {
  let moved = 0
  let readFailed = false
  let capped = true
  const seen = new Set<string>()
  for (let pass = 0; pass < 20; pass++) {
    const { data, error } = await admin
      .from('uir_mcdo_sends')
      .select('uir_id, state')
      .eq('lane', 'new')
      .in('state', MOVABLE_STATES)
      .lt('created_at', beforeIso)
      .order('uir_id', { ascending: true })
      .limit(500)
    if (error) {
      console.error('[mcdo-uir-stats] re-lane read failed', { code: error.code })
      readFailed = true
      capped = false
      break
    }
    const rows = ((data ?? []) as Array<{ uir_id: string; state: string }>).filter((r) => !seen.has(r.uir_id))
    if (rows.length === 0) { capped = false; break }
    let movedThisPass = 0
    for (const r of rows) {
      seen.add(r.uir_id)
      const res = await admin.rpc('mcdo_transition', {
        p_uir: r.uir_id,
        p_expected_state: [r.state],
        p_expected_input_rev: null,
        p_to: r.state,
        p_patch: { lane: 'backlog' },
        p_actor: userId,
        p_source: 'admin',
        p_reason: 'new_lane_switched_on',
      })
      if (!res?.error && res?.data === true) movedThisPass++
    }
    moved += movedThisPass
    if (movedThisPass === 0) { capped = false; break }
  }
  if (readFailed || capped) return { moved, complete: false }
  // Nothing old may be left in the new lane in ANY live state: a row still `sending` would be posted as a new-lane row the moment
  // the switch goes on (its claim goes stale and recovery re-queues it in the same lane).
  const { count, error } = await admin
    .from('uir_mcdo_sends')
    .select('uir_id', { count: 'exact', head: true })
    .eq('lane', 'new')
    .in('state', [...MOVABLE_STATES, 'sending'])
    .lt('created_at', beforeIso)
  if (error) {
    console.error('[mcdo-uir-stats] re-lane check failed', { code: error.code })
    return { moved, complete: false }
  }
  return { moved, complete: (count ?? 1) === 0 }
}

const NEW_LANE_BUSY = 'Some earlier reports are still being processed, so the new-report switch was left off. Try again in a minute.'

// ---------------------------------------------------------------------------------------------------------------------
// Switches, pace, pauses
// ---------------------------------------------------------------------------------------------------------------------

export async function updateMcdoSwitches(input: {
  newEnabled?: boolean
  backlogEnabled?: boolean
}): Promise<McdoResult<{ newEnabled: boolean; backlogEnabled: boolean; movedToBacklog: number; aiCapReminder: boolean }>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  const userId = auth.access.userId

  const wantNew = input?.newEnabled
  const wantBacklog = input?.backlogEnabled
  if ((wantNew !== undefined && typeof wantNew !== 'boolean') || (wantBacklog !== undefined && typeof wantBacklog !== 'boolean')) {
    return fail('Choose a valid switch position.')
  }
  if (wantNew === undefined && wantBacklog === undefined) return fail('Choose which switch to change.')

  const admin = db()
  const st = await readSettings(admin)
  if (!st) return fail(RETRY)

  const turnNewOn = wantNew === true && !st.new_enabled
  const turnBacklogOn = wantBacklog === true && !st.backlog_enabled

  if (turnNewOn || turnBacklogOn) {
    if (!mcdoTargetConfig()) return fail(NOT_LIVE)
    const target = await readTarget(admin, 'mcdo')
    if (!target) return fail(RETRY)
    if (!target.approved_hash) return fail("Approve the McDo form's definition first (Form definition card).")
    if (target.definition_hash !== target.approved_hash) {
      return fail('The McDo form has changed since it was approved. Review the changes and approve it again first.')
    }
    if (!st.mcdo_client_id) return fail('The McDonalds client could not be found. Check the client list first.')
    if (turnBacklogOn && !st.import_confirmed_at) {
      return fail('Confirm the workbook import first (Import card): the backlog starts only after the match rate has been checked.')
    }
  }

  const nowIso = new Date().toISOString()
  const patch: Row = {}
  if (wantNew !== undefined && wantNew !== st.new_enabled) {
    patch.new_enabled = wantNew
    if (turnNewOn) Object.assign(patch, { new_enabled_at: nowIso, new_enabled_by: userId })
  }
  if (wantBacklog !== undefined && wantBacklog !== st.backlog_enabled) {
    patch.backlog_enabled = wantBacklog
    if (turnBacklogOn) {
      Object.assign(patch, { backlog_enabled_by: userId, backlog_started_on: st.backlog_started_on ?? todayPHT() })
    }
  }

  const result = {
    newEnabled: patch.new_enabled ?? st.new_enabled,
    backlogEnabled: patch.backlog_enabled ?? st.backlog_enabled,
    movedToBacklog: 0,
    aiCapReminder: turnBacklogOn,
  }
  if (Object.keys(patch).length === 0) return done(result)

  if (turnNewOn) {
    // Order matters: stamp the cut-off and move the old rows FIRST, with the new lane still off (begin_attempt refuses new-lane
    // rows while it is off), and only then switch it on. If the move is incomplete the switch stays off.
    // The first write holds ONLY the cut-off stamp: every other switch in the call (backlog, ...) is applied together with
    // new_enabled at the end, so a blocked switch-on changes nothing but the stamp.
    // Two concurrent switch-ons are settled by compare-and-set, not a lock: the stamp lands only while the lane is still off, and
    // the final enable only while the stamp is still this request's. The loser gets the retry message and moves nothing more.
    const { new_enabled: _later, new_enabled_at: stamp, new_enabled_by: stampBy, ...rest } = patch
    void _later
    const stamped = await writeSettingsIf(admin, userId, { new_enabled_at: stamp, new_enabled_by: stampBy }, { new_enabled: false })
    if (stamped !== 'ok') return fail(RETRY)
    const moved = await moveNewLaneToBacklog(admin, userId, nowIso)
    result.movedToBacklog = moved.moved
    if (!moved.complete) {
      result.newEnabled = st.new_enabled
      await audit('switches_blocked', { moved_to_backlog: moved.moved })
      revalidatePath(PAGE, 'layout')
      return fail(NEW_LANE_BUSY)
    }
    const enabled = await writeSettingsIf(admin, userId, { ...rest, new_enabled: true }, { new_enabled: false, new_enabled_at: stamp })
    if (enabled !== 'ok') return fail(RETRY)
  } else if (!(await writeSettings(admin, userId, patch))) return fail(RETRY)

  await audit('switches', { new_enabled: result.newEnabled, backlog_enabled: result.backlogEnabled, moved_to_backlog: result.movedToBacklog })
  revalidatePath(PAGE, 'layout')
  return done(result)
}

export async function updateMcdoPace(input: PaceInput): Promise<McdoResult<null>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited

  const problem = input && typeof input === 'object' ? paceProblem(input) : 'Enter the pace settings.'
  if (problem) return fail(problem)

  const ok = await writeSettings(db(), auth.access.userId, {
    ramp_day1: input.rampDay1,
    ramp_days2to4: input.rampDays2to4,
    ramp_after: input.rampAfter,
    window_start: input.windowStart,
    window_end: input.windowEnd,
    new_cap_run: input.newCapRun,
    new_cap_day: input.newCapDay,
  })
  if (!ok) return fail(RETRY)

  await audit('pace', {
    ramp_day1: input.rampDay1, ramp_days2to4: input.rampDays2to4, ramp_after: input.rampAfter,
    window_start: input.windowStart, window_end: input.windowEnd, new_cap_run: input.newCapRun, new_cap_day: input.newCapDay,
  })
  revalidatePath(PAGE, 'layout')
  return done(null)
}

export async function setBacklogPaused(paused: boolean): Promise<McdoResult<{ paused: boolean }>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  if (typeof paused !== 'boolean') return fail('Choose pause or resume.')

  if (!(await writeSettings(db(), auth.access.userId, { backlog_paused: paused }))) return fail(RETRY)
  await audit(paused ? 'backlog_pause' : 'backlog_unpause')
  revalidatePath(PAGE, 'layout')
  return done({ paused })
}

/** Day 2 and later of the backlog wait for this (spec D3). */
export async function continueBacklog(): Promise<McdoResult<null>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited

  if (!(await writeSettings(db(), auth.access.userId, { backlog_continue_at: new Date().toISOString() }))) return fail(RETRY)
  await audit('backlog_continue')
  revalidatePath(PAGE, 'layout')
  return done(null)
}

/** D15: no auto-resume; the admin clears the AI pause once the cause is fixed. The sender pauses again if it is not. */
export async function resumeAfterAiPause(): Promise<McdoResult<null>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited

  if (!(await writeSettings(db(), auth.access.userId, { ai_paused_at: null, ai_paused_reason: null }))) return fail(RETRY)
  await audit('ai_resume')
  revalidatePath(PAGE, 'layout')
  return done(null)
}

export async function resumeSending(): Promise<McdoResult<null>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  const admin = db()

  const target = await readTarget(admin, 'mcdo')
  if (target?.approved_hash && target.definition_hash !== target.approved_hash) {
    return fail('The McDo form has changed since it was approved. Review the changes and approve it again before resuming.')
  }
  const ok = await writeSettings(admin, auth.access.userId, {
    send_paused_at: null,
    send_paused_reason: null,
    backoff_until: null,
    consecutive_failures: 0,
    consecutive_uncertain: 0,
    consecutive_presend: 0,
  })
  if (!ok) return fail(RETRY)
  await audit('send_resume')
  revalidatePath(PAGE, 'layout')
  return done(null)
}

// ---------------------------------------------------------------------------------------------------------------------
// Form definition and targets
// ---------------------------------------------------------------------------------------------------------------------

const isTargetName = (t: unknown): t is 'test' | 'mcdo' => t === 'test' || t === 'mcdo'

export async function refreshFormDefinition(target: 'test' | 'mcdo'): Promise<McdoResult<FormRefreshData>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  if (!isTargetName(target)) return fail('Choose the test form or the McDo form.')
  const admin = db()

  const row = await readTarget(admin, target)
  if (!row) return fail(RETRY)

  let cfg
  if (target === 'mcdo') {
    cfg = mcdoTargetConfig()
    if (!cfg) return fail("The McDo form can only be read from the live app (Production), not from here.")
  } else {
    if (!row.form_url) return fail('Save a test form address first.')
    const mcdoId = mcdoTargetConfig()?.formId ?? null
    const checked = validateTestFormUrl(row.form_url, mcdoId)
    if (!checked.ok) return fail(FORM_URL_MESSAGES[checked.error])
    cfg = checked.cfg
  }

  const fetched = await fetchFormDefinition(cfg)
  if (!fetched.ok) {
    return fail(fetched.reason === 'closed' ? 'The form is closed to responses right now.' : 'Could not read the form. Try again in a moment.')
  }
  const def = fetched.def
  const hash = definitionFingerprint(def)
  const checkedAt = new Date().toISOString()

  const { error } = await admin
    .from('mcdo_form_targets')
    .update({
      form_id: cfg.formId,
      tenant_id: def.ownerTenantId,
      owner_id: def.ownerId,
      definition: def,
      definition_hash: hash,
      checked_at: checkedAt,
      updated_at: checkedAt,
    })
    .eq('target', target)
  if (error) {
    console.error('[mcdo-uir-stats] definition write failed', { target, code: error.code })
    return fail(RETRY)
  }

  const before = row.definition as FormDefinition | null
  const changes = before && row.definition_hash !== hash ? diffDefinitions(before, def).slice(0, 40) : []
  const resolved = resolveQuestions(def)
  const data: FormRefreshData = {
    hash,
    checkedAt,
    approved: row.approved_hash === hash,
    changed: Boolean(row.approved_hash) && row.approved_hash !== hash,
    changes,
    missingQuestions: resolved.ok ? 0 : resolved.missing.length,
  }
  await audit('form_refresh', { target, changed: data.changed, missing_questions: data.missingQuestions })
  revalidatePath(PAGE, 'layout')
  return done(data)
}

/** Rows held `form_changed` are re-checked once their form is approved again. */
async function recheckFormChangedHolds(admin: Row): Promise<number> {
  const seen = new Set<string>()
  let rechecked = 0
  for (let pass = 0; pass < 10; pass++) {
    const { data, error } = await admin
      .from('uir_mcdo_sends')
      .select('uir_id')
      .eq('state', 'held')
      .contains('hold_reasons', ['form_changed'])
      .order('uir_id', { ascending: true })
      .limit(1000)
    if (error) {
      console.error('[mcdo-uir-stats] form_changed read failed', { code: error.code })
      break
    }
    const ids = ((data ?? []) as Array<{ uir_id: string }>).map((r) => r.uir_id).filter((id) => !seen.has(id))
    if (ids.length === 0) break
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500)
      chunk.forEach((id) => seen.add(id))
      const res = await admin.rpc('invalidate_mcdo_sends', { p_uir_ids: chunk, p_detachment_id: null, p_our_type: null, p_reason: 'form_approved' })
      if (res?.error) console.error('[mcdo-uir-stats] invalidate failed', { code: res.error.code })
      else rechecked += chunk.length
    }
  }
  return rechecked
}

export async function approveFormDefinition(target: 'test' | 'mcdo', hash: string): Promise<McdoResult<{ rechecked: number }>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  if (!isTargetName(target) || typeof hash !== 'string' || hash === '') return fail('Choose the form and refresh it first.')
  const admin = db()

  const row = await readTarget(admin, target)
  if (!row) return fail(RETRY)
  if (!row.definition || row.definition_hash !== hash) {
    return fail('The form changed since you looked at it. Refresh it and review the changes again.')
  }
  const resolved = resolveQuestions(row.definition as FormDefinition)
  if (!resolved.ok) {
    return fail(`The form no longer has ${resolved.missing.length} question${resolved.missing.length === 1 ? '' : 's'} the sender needs, so it cannot be approved.`)
  }

  const { error } = await admin
    .from('mcdo_form_targets')
    .update({ approved_hash: hash, updated_at: new Date().toISOString() })
    .eq('target', target)
    .eq('definition_hash', hash)
  if (error) {
    console.error('[mcdo-uir-stats] approve write failed', { target, code: error.code })
    return fail(RETRY)
  }

  const rechecked = target === 'mcdo' ? await recheckFormChangedHolds(admin) : 0
  await audit('form_approve', { target, rechecked })
  revalidatePath(PAGE, 'layout')
  return done({ rechecked })
}

export async function saveFormTarget(input: { target: 'test'; formUrl: string }): Promise<McdoResult<null>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  // Only the test form is stored: the real McDo address lives in Production's environment, never in a row.
  if (input?.target !== 'test' || typeof input.formUrl !== 'string') return fail('Only the test form address can be saved here.')
  const admin = db()

  const mcdoRow = await readTarget(admin, 'mcdo')
  const mcdoId = mcdoTargetConfig()?.formId ?? (typeof mcdoRow?.form_id === 'string' ? mcdoRow.form_id : null)
  const checked = validateTestFormUrl(input.formUrl, mcdoId)
  if (!checked.ok) return fail(FORM_URL_MESSAGES[checked.error])

  // A new address starts clean: the old definition and its approval do not carry over.
  const { error } = await admin
    .from('mcdo_form_targets')
    .update({
      form_url: checked.cfg.formUrl,
      form_id: checked.cfg.formId,
      tenant_id: null,
      owner_id: null,
      definition: null,
      definition_hash: null,
      approved_hash: null,
      checked_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('target', 'test')
  if (error) {
    console.error('[mcdo-uir-stats] test target write failed', { code: error.code })
    return fail(RETRY)
  }
  await audit('test_target_save', { target: 'test' })
  revalidatePath(PAGE, 'layout')
  return done(null)
}

// ---------------------------------------------------------------------------------------------------------------------
// Type mapping
// ---------------------------------------------------------------------------------------------------------------------

/** Groups of this type that already exist, marked dirty so their repeat chains are recomputed (locked anchors included). */
async function dirtyChainGroupsOfType(admin: Row, colour: string, ourType: string): Promise<void> {
  const escaped = ourType.replace(/[\\%_]/g, (c) => `\\${c}`)
  const { data, error } = await admin.from('uir_mcdo_sends').select('chain_group').like('chain_group', `%|${colour}|${escaped}`).limit(1000)
  if (error) console.error('[mcdo-uir-stats] chain group read failed', { code: error.code })
  const groups = new Set(((data ?? []) as Array<{ chain_group: string | null }>).map((r) => r.chain_group).filter((g): g is string => !!g))
  for (const group of [...groups].slice(0, 200)) {
    const res = await admin.rpc('mcdo_bump_chain_dirty', { p_group: group })
    if (res?.error) console.error('[mcdo-uir-stats] chain dirty mark failed', { code: res.error.code })
  }
}

export async function saveTypeMapping(input: {
  id?: number
  ourColour: McdoColour
  ourType: string
  /** null = held for a pick (no clear McDo match). */
  mcdoType: string | null
  ongoing: boolean
  /** Send reports of this type as CASE CLOSED even inside the 30 days. */
  caseClosed: boolean
  active: boolean
}): Promise<McdoResult<null>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  const userId = auth.access.userId

  const ourType = typeof input?.ourType === 'string' ? input.ourType.trim() : ''
  if (!MCDO_COLOURS.includes(input?.ourColour)) return fail('Choose a valid colour.')
  if (ourType === '' || ourType.length > 120) return fail('Enter the type of incident.')
  if (typeof input.ongoing !== 'boolean' || typeof input.active !== 'boolean') return fail('Choose ongoing and active.')
  if (typeof input.caseClosed !== 'boolean') return fail('Choose whether this type is sent as CASE CLOSED.')
  if (input.mcdoType !== null && typeof input.mcdoType !== 'string') return fail('Choose a McDo type from the list.')
  if (input.id !== undefined && !Number.isInteger(input.id)) return fail('That mapping is not valid.')

  const admin = db()
  if (input.mcdoType !== null) {
    const target = await readTarget(admin, 'mcdo')
    if (!target?.definition) return fail("Read the McDo form first (Form definition card): types are checked against the form's own choices.")
    const resolved = resolveQuestions(target.definition as FormDefinition)
    if (!resolved.ok) return fail('The stored McDo form is missing questions the sender needs. Refresh it first.')
    if (!colourOfType(resolved.q, input.mcdoType)) return fail("That is not a choice on McDo's form. Pick one from the list.")
  }

  let colour: string = input.ourColour
  let type = ourType
  if (input.id !== undefined) {
    // The row's own colour and type decide which reports are re-checked (the RPC reads them from the row as well).
    const { data: existing, error: readError } = await admin.from('mcdo_type_mappings').select('id, our_colour, our_type').eq('id', input.id).maybeSingle()
    if (readError || !existing) return fail('That mapping no longer exists. Reload and try again.')
    colour = existing.our_colour
    type = existing.our_type
  }

  // One transaction: the mapping row, the mapping_version bump and sending every unlocked report of that type back through the
  // classifier. A sender can therefore never begin a POST on the old mapping after the new one is visible.
  // A deadlock (40P01) rolled the whole transaction back, so trying again is safe: up to two more tries after a short random wait.
  let saved
  for (let attempt = 0; ; attempt++) {
    saved = await admin.rpc('mcdo_save_type_mapping', {
      p_id: input.id ?? null,
      p_colour: colour,
      p_type: type,
      p_mcdo_type: input.mcdoType,
      p_ongoing: input.ongoing,
      p_active: input.active,
      p_actor: userId,
      p_case_closed: input.caseClosed,
    })
    if (saved.error?.code !== DEADLOCK || attempt >= SAVE_DEADLOCK_RETRIES) break
    await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 150))
  }
  if (saved.error) {
    console.error('[mcdo-uir-stats] mapping save failed', { code: saved.error.code })
    return fail(input.id === undefined && saved.error.code === '23505' ? 'That type already has a mapping. Edit the existing one.' : RETRY)
  }
  await dirtyChainGroupsOfType(admin, colour, type)

  await audit('mapping_save', { colour, ongoing: input.ongoing, case_closed: input.caseClosed, active: input.active, held: input.mcdoType === null })
  revalidatePath(PAGE, 'layout')
  return done(null)
}

// ---------------------------------------------------------------------------------------------------------------------
// Test send and import confirmation
// ---------------------------------------------------------------------------------------------------------------------

export async function testSend(input: { uirIds?: string[]; nextN?: number }): Promise<McdoResult<TestSendData>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited

  let res: McdoResult<TestSendData>
  try {
    res = await runTestSend({ actorId: auth.access.userId, uirIds: input?.uirIds, nextN: input?.nextN })
  } catch (error) {
    console.error('[mcdo-uir-stats] test send failed', { error })
    return fail('The test send stopped unexpectedly. Check the test form for any responses before trying again.')
  }
  if ('error' in res) return res

  const count = (s: string) => res.data.results.filter((r) => r.status === s).length
  await audit('test_send', { rows: res.data.results.length, sent: count('sent'), held: count('held') })
  // A test send changes no delivery state, so there is nothing for the page to re-read.
  return res
}

/** Records that the admin has seen the latest workbook import's match rate (the backlog switch needs this). */
export async function confirmImport(importId?: string): Promise<McdoResult<{ importId: string }>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  const userId = auth.access.userId
  const admin = db()

  const { data, error } = await admin
    .from('mcdo_form_imports')
    .select('id, status, summary, finished_at')
    .eq('status', 'finished')
    .order('created_at', { ascending: false })
    .limit(1)
  if (error) {
    console.error('[mcdo-uir-stats] import read failed', { code: error.code })
    return fail(RETRY)
  }
  const latest = ((data ?? []) as Row[])[0]
  if (!latest) return fail('Upload and finish a workbook import first (Import card), then check its match rate.')
  if (importId !== undefined && importId !== latest.id) return fail('A newer import has finished since you looked. Reload and check its match rate.')
  // finishMcdoImport claims the import as 'finished' with a null summary, then matches: there is no match rate to check yet.
  if (latest.summary === null || latest.summary === undefined) {
    return fail(isStaleClaim(latest.finished_at) ? STALE_CLAIM_MESSAGE : 'That import is still being matched. Wait for it to finish, then check its match rate.')
  }

  const nowIso = new Date().toISOString()
  const { error: importError } = await admin
    .from('mcdo_form_imports')
    .update({ status: 'confirmed', confirmed_at: nowIso, confirmed_by: userId })
    .eq('id', latest.id)
    .eq('status', 'finished')
  if (importError) {
    console.error('[mcdo-uir-stats] import confirm failed', { code: importError.code })
    return fail(RETRY)
  }
  if (!(await writeSettings(admin, userId, { import_confirmed_at: nowIso, import_confirmed_by: userId }))) return fail(RETRY)

  await audit('import_confirm', { import_id: latest.id })
  revalidatePath(PAGE, 'layout')
  return done({ importId: latest.id as string })
}

// ---------------------------------------------------------------------------------------------------------------------
// Workbook import (plan Task 14): the browser reduces McDo's export to six matching fields and sends it in chunks; finishing
// matches it once against our unsent reports. Narrative columns are refused at the door (chunks.ts), never trimmed.
// ---------------------------------------------------------------------------------------------------------------------

/** finishMcdoImport claims an import (status 'finished', summary null) before it matches. A worker killed mid-match (the page's maxDuration is
 *  300 s) leaves that claim behind, so a claim older than this is treated as dead and can be taken over by a new finish. */
const STALE_IMPORT_CLAIM_MS = 10 * 60 * 1000
const STALE_CLAIM_MESSAGE = 'Matching that import stopped before it finished. Finish the import again: it is safe to repeat and nothing was lost.'
const isStaleClaim = (finishedAt: unknown) => {
  const at = typeof finishedAt === 'string' ? Date.parse(finishedAt) : NaN
  return Number.isFinite(at) && Date.now() - at > STALE_IMPORT_CLAIM_MS
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One chunk of the reduced workbook. `importId = null` starts a new import (the first chunk). */
export async function importMcdoChunk(
  importId: string | null,
  rows: unknown,
  filename?: string,
): Promise<McdoResult<{ importId: string; accepted: number; totalRows: number }>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  const userId = auth.access.userId

  const checked = validateChunk(rows)
  if (!('ok' in checked)) return fail(checked.error)
  if (importId !== null && (typeof importId !== 'string' || !UUID.test(importId))) return fail('That import is not valid. Start the upload again.')
  const name = typeof filename === 'string' ? filename.trim().slice(0, 200) : ''

  const admin = db()
  let id = importId
  if (id === null) {
    const { data, error } = await admin
      .from('mcdo_form_imports')
      .insert({ filename: name || 'workbook', uploaded_by: userId, status: 'loading', total_rows: 0 })
      .select('id')
      .single()
    if (error || !data?.id) {
      console.error('[mcdo-uir-stats] import start failed', { code: error?.code })
      return fail(RETRY)
    }
    id = data.id as string
    await audit('import_start', { import_id: id })
  } else {
    const { data, error } = await admin.from('mcdo_form_imports').select('id, status').eq('id', id).maybeSingle()
    if (error) {
      console.error('[mcdo-uir-stats] import read failed', { code: error.code })
      return fail(RETRY)
    }
    if (!data) return fail('That import was not found. Start the upload again.')
    if (data.status !== 'loading') return fail('That import is already finished. Start a new upload.')
  }

  const { count: before } = await admin.from('mcdo_form_import_rows').select('id', { count: 'exact', head: true }).eq('import_id', id)
  if ((before ?? 0) + checked.rows.length > MAX_IMPORT_ROWS) return fail('That workbook has more rows than the import accepts.')

  const { error: insertError } = await admin.from('mcdo_form_import_rows').upsert(
    checked.rows.map((r) => ({
      import_id: id,
      response_id: r.responseId,
      store_number: r.storeNumber,
      date_reported: r.dateReported,
      when_date: r.whenDate,
      mcdo_type: r.mcdoType,
      agency: r.agency,
      // the loose matcher's fingerprint: hashes and numbers only, validated (and EAGLEWATCH-only) by validateChunk; the table CHECKs repeat it
      when_time: r.whenTime,
      desc_sig: r.descSig,
      desc_nums: r.descNums,
      nums_overflow: r.numsOverflow,
      desc_format: r.descFormat,
    })),
    { onConflict: 'import_id,response_id', ignoreDuplicates: true },
  )
  if (insertError) {
    console.error('[mcdo-uir-stats] import rows write failed', { code: insertError.code })
    return fail(RETRY)
  }

  const { count: after } = await admin.from('mcdo_form_import_rows').select('id', { count: 'exact', head: true }).eq('import_id', id)
  const totalRows = after ?? (before ?? 0) + checked.rows.length
  const { error: totalError } = await admin.from('mcdo_form_imports').update({ total_rows: totalRows }).eq('id', id)
  if (totalError) console.error('[mcdo-uir-stats] import total write failed', { code: totalError.code })
  return done({ importId: id as string, accepted: checked.rows.length, totalRows })
}

/** Matches the uploaded rows against our unsent reports once and stores the summary the admin checks before `confirmImport`. */
export async function finishMcdoImport(importId: string): Promise<McdoResult<{ importId: string; summary: ImportSummary }>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  const userId = auth.access.userId
  if (typeof importId !== 'string' || !UUID.test(importId)) return fail('That import is not valid. Start the upload again.')

  const admin = db()
  const { data: current, error: readError } = await admin.from('mcdo_form_imports').select('id, status, total_rows, summary, finished_at').eq('id', importId).maybeSingle()
  if (readError) {
    console.error('[mcdo-uir-stats] import read failed', { code: readError.code })
    return fail(RETRY)
  }
  if (!current) return fail('That import was not found. Start the upload again.')
  // A claim whose worker died (finished, no summary, older than the action can run) may be taken over; a fresh one never.
  const takeover = current.status === 'finished' && (current.summary === null || current.summary === undefined) && isStaleClaim(current.finished_at)
  if (current.status !== 'loading' && !takeover) {
    return fail(current.status === 'finished' && (current.summary === null || current.summary === undefined) ? 'That import is still being matched. Wait a few minutes: if it does not finish, finish it again.' : 'That import is already finished.')
  }
  if (!current.total_rows) return fail('That import has no rows.')

  // Claim it first: a second click (or tab) finds it no longer loading, so the matching runs once. The takeover claim is conditional
  // on the same dead claim (same status, still no summary, still older than the cutoff), so two takeovers cannot both win.
  const nowIso = new Date().toISOString()
  const claimQuery = admin.from('mcdo_form_imports').update({ status: 'finished', finished_at: nowIso, summary: null }).eq('id', importId)
  const claim = await (takeover
    ? claimQuery.eq('status', 'finished').is('summary', null).lt('finished_at', new Date(Date.now() - STALE_IMPORT_CLAIM_MS).toISOString())
    : claimQuery.eq('status', 'loading')
  ).select('id')
  if (claim.error) {
    console.error('[mcdo-uir-stats] import claim failed', { code: claim.error.code })
    return fail(RETRY)
  }
  if (!claim.data || claim.data.length === 0) return fail('That import is already finished.')

  const release = async () => {
    const r = await admin.from('mcdo_form_imports').update({ status: 'loading', finished_at: null, summary: null }).eq('id', importId)
    if (r.error) console.error('[mcdo-uir-stats] import release failed', { code: r.error.code })
  }
  const FAILED = 'Matching the workbook did not complete. Nothing was lost: finish the import again.'
  let summary: ImportSummary
  try {
    summary = await applyImport(importId, userId)
  } catch (e) {
    console.error('[mcdo-uir-stats] import apply failed', { code: (e as { code?: string } | null)?.code })
    await release()
    return fail(FAILED)
  }
  const { error: summaryError } = await admin.from('mcdo_form_imports').update({ summary }).eq('id', importId)
  if (summaryError) {
    console.error('[mcdo-uir-stats] import summary write failed', { code: summaryError.code })
    await release()
    return fail(FAILED)
  }

  await audit('import_finish', {
    import_id: importId,
    eaglewatch_rows: summary.eaglewatchRows,
    matched_rows: summary.matchedRows,
    skipped_as_duplicate: summary.skippedAsDuplicate,
    resolved_uncertain: summary.resolvedUncertain,
  })
  revalidatePath(PAGE, 'layout')
  return done({ importId, summary })
}

// ---------------------------------------------------------------------------------------------------------------------
// Looser duplicate matcher (issue #2387): preview -> explicit apply -> bulk undo. Same gates as finishMcdoImport (admin tier + the
// reports-admin section edit, a denial throws), same rate limit, every id validated. Nothing here sends to McDo. The apply writes ONLY the pair
// set of the preview generation the admin reviewed (carried as `previewId`); a re-check mints a new generation and needs fresh consent.
// ---------------------------------------------------------------------------------------------------------------------

const LOOSE_MESSAGES: Record<LooseError, string> = {
  unknown_import: 'That import was not found. Reload the page.',
  not_finished: 'Finish matching that import first.',
  applying: 'Another tab is applying the reviewed duplicates right now. Wait a minute, then reload.',
  in_progress: 'Those duplicates are already being applied. Wait a minute, then reload.',
  already_applied: 'Those duplicates were already applied. Reload to see the result.',
  preview_replaced: 'The check was run again since you reviewed it. Review the new result before applying.',
  nothing_to_apply: 'There is nothing to apply from that check.',
  failed: 'That did not complete. Nothing unsafe was written: reload and check the result.',
}
// An apply that failed part-way may already have set reports aside: never say nothing was written.
const LOOSE_APPLY_INCOMPLETE = 'The apply stopped before it finished, so some reports may already have been set aside as duplicates. Reload to see what was applied; you can apply again or undo.'
// An undo that failed part-way may already have put reports back in the queue: same rule.
const LOOSE_UNDO_INCOMPLETE = 'The undo stopped before it finished, so some links may already have been undone. Reload to see what is left; you can undo again.'
const looseFail = (e: LooseError): { error: string } => fail(LOOSE_MESSAGES[e])

/** Read-only check of an import's remaining unpaired responses against ALL our reports on the same store and day; stores the reviewed pair set. */
export async function previewLooseDuplicates(importId: string): Promise<McdoResult<LoosePreviewView>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  if (typeof importId !== 'string' || !UUID.test(importId)) return fail('That import is not valid. Reload the page.')
  let res
  try {
    res = await previewLoose(importId, auth.access.userId)
  } catch (e) {
    console.error('[mcdo-uir-stats] loose preview failed', { code: (e as { code?: string } | null)?.code })
    return fail(LOOSE_MESSAGES.failed)
  }
  if ('error' in res) return looseFail(res.error)
  await audit('loose_preview', {
    import_id: importId,
    would_apply: res.data.wouldApply,
    already_sent: res.data.alreadySent,
    uncertain: res.data.uncertain,
    weak: res.data.weak,
  })
  revalidatePath(PAGE)
  return done(res.data)
}

/** Applies exactly the reviewed generation `previewId`: the "Also skip N likely duplicates" tick, confirmed. */
export async function applyLooseDuplicates(importId: string, previewId: string): Promise<McdoResult<LooseApplyCounts>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  if (typeof importId !== 'string' || !UUID.test(importId) || typeof previewId !== 'string' || !UUID.test(previewId)) return fail('That check is not valid. Run it again.')
  let res
  try {
    res = await applyLoose(importId, previewId, auth.access.userId)
  } catch (e) {
    console.error('[mcdo-uir-stats] loose apply failed', { code: (e as { code?: string } | null)?.code })
    return fail(LOOSE_APPLY_INCOMPLETE)
  }
  const counts = (c: LooseApplyCounts) => ({ import_id: importId, applied: c.applied, stale: c.stale, sent_since: c.sentSince, refused: c.refused, failed: c.failed })
  if ('error' in res) {
    if (!res.partial) return looseFail(res.error)
    await audit('loose_apply', { ...counts(res.partial), incomplete: true })
    revalidatePath(PAGE)
    return fail(LOOSE_APPLY_INCOMPLETE)
  }
  await audit('loose_apply', counts(res.data))
  revalidatePath(PAGE)
  return done(res.data)
}

/** Reverts every looser-duplicate link of one import whose report is still set aside; a link that changed since is reported, never forced. */
export async function undoLooseDuplicates(importId: string): Promise<McdoResult<LooseUndoCounts>> {
  const auth = await requireAdminSectionEdit(SECTION, WHAT)
  if (!auth.ok) throw new Error(auth.error)
  const limited = await rateLimited(auth.access.userId)
  if (limited) return limited
  if (typeof importId !== 'string' || !UUID.test(importId)) return fail('That import is not valid. Reload the page.')
  let res
  try {
    res = await undoLooseLinks(importId, auth.access.userId)
  } catch (e) {
    console.error('[mcdo-uir-stats] loose undo failed', { code: (e as { code?: string } | null)?.code })
    return fail(LOOSE_UNDO_INCOMPLETE)
  }
  const counts = (c: LooseUndoCounts) => ({ import_id: importId, undone: c.undone, changed: c.changed, failed: c.failed })
  if ('error' in res) {
    if (!res.partial) return looseFail(res.error)
    await audit('loose_undo', { ...counts(res.partial), incomplete: true })
    revalidatePath(PAGE)
    return fail(LOOSE_UNDO_INCOMPLETE)
  }
  await audit('loose_undo', counts(res.data))
  revalidatePath(PAGE)
  return done(res.data)
}

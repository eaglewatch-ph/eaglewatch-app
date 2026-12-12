'use server'

// Server actions behind the Discipline Cases "Nudge" on stalled IAS cases.
// The in-app + email machinery lives in lib/discipline/nudge-core.ts so the
// daily auto-nudge cron reuses the exact same core. These actions own only the
// gates (RBAC + rate-limit + registry kill-switch) and the session actor. A nudge
// notifies and emails the whole discipline team, so it needs Discipline EDIT, not
// just view (owner decision 2026-11-12), like Record action.

import { createAdminClient } from '@/lib/supabase/admin'
import { requireDisciplineEditor } from '@/lib/admin-rbac/access'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { buildDisciplineNudgeEmail, buildDisciplineNudgeDigestEmail } from '@/lib/notifications/templates'
import { isStalled } from '@/lib/dashboard/anomalies/rules/stalled-discipline'
import { THRESHOLDS } from '@/lib/dashboard/anomalies/thresholds'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import {
  nudgeCaseCore, emailDisciplineRecipients, resolveDisciplineRecipients,
  NUDGE_KIND, APP_URL, type NudgeCaseFacts,
} from '@/lib/discipline/nudge-core'
import { NUDGE_BULK_CAP, NUDGE_OVER_CAP_REASON } from './lib/nudge-cap'
import { DISCIPLINE_NUDGE_THROTTLE_HOURS } from './lib/nudge-throttle'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

const KIND = NUDGE_KIND

// requireDisciplineEditor's denial reads "Only Discipline staff can void or edit IAS records." (its other callers
// void and edit IAS records), which is wrong for a nudge. Keep its unauthenticated text, word the editor denial for nudges.
const NOT_AUTHENTICATED = 'Not authenticated.'
const NUDGE_EDITOR_DENIED = 'Only Discipline editors can send nudges.'
const nudgeDenial = (error: string) => (error === NOT_AUTHENTICATED ? error : NUDGE_EDITOR_DENIED)

export type NudgeResult = { ok: true; recipients: number } | { ok: false; error: string }
export type BulkNudgeResult =
  | { ok: true; nudged: string[]; skipped: { iasId: string; reason: string }[] }
  | { ok: false; error: string }

/** Nudge ONE stalled IAS case + per-case email. */
export async function nudgeDisciplineCase(input: { iasId: string }): Promise<NudgeResult> {
  try {
    const gate = await requireDisciplineEditor()
    if (!gate.ok) return { ok: false, error: nudgeDenial(gate.error) }
    const limit = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId })
    if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
    const meta = await getNotificationMeta('personal', KIND)
    if (!meta.enabled) return { ok: false, error: 'Stalled-case nudges are currently disabled.' }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = createAdminClient() as any
    const recipientIds = await resolveDisciplineRecipients()
    if (recipientIds.length === 0) return { ok: false, error: 'No active discipline staff to notify.' }

    const { data: actor } = await sb.from('profiles').select('full_name').eq('id', gate.access.userId).maybeSingle()
    const actorName = actor?.full_name ?? 'An admin'
    const today = todayPHT()
    const nowISO = new Date().toISOString()

    const res = await nudgeCaseCore(sb, { iasId: input.iasId, recipientIds, actorUserId: gate.access.userId, actorName, nowISO, today, kind: 'nudge' })
    if (!res.ok) return { ok: false, error: res.reason }

    if (meta.channels.includes('email')) {
      await emailDisciplineRecipients(
        sb,
        recipientIds,
        (rid) => buildDisciplineNudgeEmail({ guardName: res.facts.guardName, blotter: res.facts.blotter, actorName, iasId: res.facts.iasId }, { appUrl: APP_URL, recipientId: rid }),
        { kind: KIND, resourceId: res.facts.iasId },
      )
    }
    return { ok: true, recipients: recipientIds.length }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Unexpected error sending the nudge.' }
  }
}

/** Shared bulk path: loop the core over the ids (same resolved recipients), then send
 *  ONE digest email per recipient over the cases that actually applied. */
async function bulkNudgeWithDigest(iasIds: string[], actorUserId: string): Promise<BulkNudgeResult> {
  const meta = await getNotificationMeta('personal', KIND)
  if (!meta.enabled) return { ok: false, error: 'Stalled-case nudges are currently disabled.' }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any
  const recipientIds = await resolveDisciplineRecipients()
  if (recipientIds.length === 0) return { ok: false, error: 'No active discipline staff to notify.' }

  const { data: actor } = await sb.from('profiles').select('full_name').eq('id', actorUserId).maybeSingle()
  const actorName = actor?.full_name ?? 'An admin'
  const today = todayPHT()
  const nowISO = new Date().toISOString()

  const unique = [...new Set(iasIds)]
  const ids = unique.slice(0, NUDGE_BULK_CAP)
  const nudged: string[] = []
  const skipped: { iasId: string; reason: string }[] = []
  const applied: NudgeCaseFacts[] = []
  // Ids past the cap are reported back, never dropped, so the caller cannot read the result as "all sent".
  for (const iasId of unique.slice(NUDGE_BULK_CAP)) skipped.push({ iasId, reason: NUDGE_OVER_CAP_REASON })
  for (const iasId of ids) {
    const res = await nudgeCaseCore(sb, { iasId, recipientIds, actorUserId, actorName, nowISO, today, kind: 'nudge' })
    if (res.ok) { nudged.push(iasId); applied.push(res.facts) }
    else skipped.push({ iasId, reason: res.reason })
  }

  if (meta.channels.includes('email') && applied.length > 0) {
    await emailDisciplineRecipients(
      sb,
      recipientIds,
      (rid) => buildDisciplineNudgeDigestEmail(applied.map((f) => ({ guardName: f.guardName, blotter: f.blotter })), { appUrl: APP_URL, recipientId: rid, actorName }),
      { kind: KIND },
    )
  }
  return { ok: true, nudged, skipped }
}

/** Bulk nudge selected cases (one digest per recipient). */
export async function nudgeDisciplineCases(input: { iasIds: string[] }): Promise<BulkNudgeResult> {
  const gate = await requireDisciplineEditor()
  if (!gate.ok) return { ok: false, error: nudgeDenial(gate.error) }
  const limit = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  return bulkNudgeWithDigest(input.iasIds, gate.access.userId)
}

/** Nudge EVERY currently-stalled IAS case (set derived server-side), one digest per
 *  recipient. Backs the workbench header button + the dashboard StalledNudgeButton. */
export async function nudgeAllStalledCases(): Promise<BulkNudgeResult> {
  const gate = await requireDisciplineEditor()
  if (!gate.ok) return { ok: false, error: nudgeDenial(gate.error) }
  const limit = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any
  const today = todayPHT()
  const cutoff = addDaysPHT(today, -THRESHOLDS.stalledDisciplineDays)
  // Oldest filed first (id breaks ties): a stable, unique order, so the cap below always takes the same
  // cases first and the rest wait their turn. fetchAllRows pages past PostgREST's 1,000-row ceiling.
  const rows = await fetchAllRows<{ id: string; filed_at: string | null; action_taken: string | null }>(
    () => sb
      .from('ias_records')
      .select('id, filed_at, action_taken, voided_at')
      .is('action_taken', null)
      .is('voided_at', null)
      .lt('filed_at', cutoff + 'T00:00:00+08:00')
      .order('filed_at', { ascending: true }),
    1000,
    { tiebreak: 'id' },
  )
  const stalledIds = rows.filter((r) => isStalled(r.filed_at, r.action_taken, today)).map((r) => r.id)
  if (stalledIds.length === 0) return { ok: true, nudged: [], skipped: [] }

  // Drop cases still inside the per-case cooldown BEFORE the cap is applied. Otherwise the same first 200
  // eat the cap on every click (and are then skipped by the cooldown), and a tail past 200 is unreachable.
  // They are still reported as skipped, so the result accounts for every stalled case.
  const since = new Date(Date.now() - DISCIPLINE_NUDGE_THROTTLE_HOURS * 3_600_000).toISOString()
  const recent = await fetchAllRows<{ ias_record_id: string }>(
    () => sb.from('discipline_case_nudges').select('ias_record_id').gte('nudged_at', since),
    1000,
    { tiebreak: 'id' },
  )
  const cooling = new Set(recent.map((r) => r.ias_record_id))
  const ready = stalledIds.filter((id) => !cooling.has(id))
  const cooledSkips = stalledIds
    .filter((id) => cooling.has(id))
    .map((iasId) => ({ iasId, reason: `Already nudged in the last ${DISCIPLINE_NUDGE_THROTTLE_HOURS}h.` }))
  if (ready.length === 0) return { ok: true, nudged: [], skipped: cooledSkips }

  const res = await bulkNudgeWithDigest(ready, gate.access.userId)
  return res.ok ? { ...res, skipped: [...res.skipped, ...cooledSkips] } : res
}

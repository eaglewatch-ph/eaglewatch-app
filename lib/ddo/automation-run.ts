import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadDdoDashboard } from '@/lib/ddo/dashboard-data'
import {
  getDdoDueDay, getDdoAutogenSettings, getDdoReminderDay, isDdoEmailPaused, getDdoAutogenMax,
  getDdoAutoEmailMaster, getDdoEmailMax,
} from '@/lib/ddo/settings'
import { selectCadenceTargets } from '@/lib/ddo/cadence'
import { loadDdosToEmail, emailDdos } from '@/lib/ddo/email-send'
import { summarizeDdoEmailResults } from '@/lib/ddo/email'
import {
  shouldRunAutogen, shouldFireDigest, shouldFireReminder, shouldStampAutogenDone,
} from '@/lib/ddo/automation'
import { runDdoBulkGeneration } from '@/lib/ddo/bulk-run'
import { buildOverdueDigestMessage } from '@/lib/ddo/overdue-digest'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { createDigestRunCadence } from '@/lib/notifications/digest-cadence'
import { adminNoticeDelivered, heldWithoutChannel, type AdminDeliveryFacts } from '@/lib/notifications/notice-delivered'

const DIGEST_KIND = 'ddo.overdue_digest'
const FIRED_KEY = 'ddo.overdue_digest.last_fired_date'
const REMINDER_KEY = 'ddo.overdue_digest.last_reminder_date'
const RUN_KEY = 'ddo.autogen.last_run_date'
const DIGEST_COUNT_KEY = 'ddo.overdue_digest.last_count'
const REMINDER_COUNT_KEY = 'ddo.overdue_digest.last_reminder_count'

export type DdoAutomationOutcome = {
  today: string
  dryRun: boolean
  autogen: {
    enabled: boolean
    willRun: boolean
    nonCurrentBefore: number
    cap: number
    targeted: number
    generated: number
    skippedEmpty: number
    failed: number
    remainingAfter: number
    stamped: boolean
  }
  digest: { willFire: boolean; nonCurrent: number; fired: boolean; reason: string }
  reminder: { willFire: boolean; nonCurrent: number; fired: boolean; reason: string }
  cadence: {
    masterOn: boolean
    candidates: number   // due & not-sent & not-paused & enabled (pre-cap)
    cap: number
    targeted: number     // min(candidates, cap)
    generated: number    // generate-if-missing this run (0 in dry-run)
    emailed: number      // sent (0 in dry-run)
    failed: number
    noRecipient: number
  }
}

/** Run (or dry-run) the daily DDO automation: opt-in autogen of missing DDOs
 *  (capped, drain-aware) then the overdue digest + optional second reminder.
 *  `dryRun:true` computes every gate decision + count WITHOUT generating,
 *  sending, or stamping any cursor. */
export async function runDdoAutomation(
  supabase: SupabaseClient,
  opts: { today: string; dryRun: boolean },
): Promise<DdoAutomationOutcome> {
  const sb = supabase as any
  const { today, dryRun } = opts

  const [{ enabled, day: autogenDay }, dueDay, reminderDay, cap, cursorRes, emailPaused] = await Promise.all([
    getDdoAutogenSettings(supabase),
    getDdoDueDay(supabase),
    getDdoReminderDay(supabase),
    getDdoAutogenMax(supabase),
    sb.from('app_settings').select('key, value').in('key', [FIRED_KEY, RUN_KEY, REMINDER_KEY]),
    isDdoEmailPaused(supabase),
  ])
  const cursor = new Map<string, string>((cursorRes.data ?? []).map((r: any) => [r.key, r.value]))
  const lastRunDate = cursor.get(RUN_KEY) || null
  const lastFiredDate = cursor.get(FIRED_KEY) || null
  const lastReminderDate = cursor.get(REMINDER_KEY) || null

  const willRunAutogen = shouldRunAutogen({ enabled, today, autogenDay, lastRunDate })
  const fireDigestDay = shouldFireDigest({ today, dueDay, lastFiredDate })
  const fireReminderDay = shouldFireReminder({ today, reminderDay, lastReminderDate })

  // Paused → keep the in-app admin digest but suppress its email copy.
  const restrictChannels: ('in_app' | 'email')[] | undefined = emailPaused ? ['in_app'] : undefined

  let dash = await loadDdoDashboard(supabase)
  const nonCurrentBefore = dash.rows.filter((r) => r.status !== 'current').length

  // ── Autogen ──────────────────────────────────────────────────────────────
  const targeted = willRunAutogen ? Math.min(nonCurrentBefore, cap) : 0
  let generated = 0, skippedEmpty = 0, failed = 0
  let remainingAfter = nonCurrentBefore
  let stamped = false

  if (willRunAutogen) {
    if (dryRun) {
      // Estimate: a clean run would drain `targeted` of the missing set.
      remainingAfter = Math.max(0, nonCurrentBefore - targeted)
      stamped = shouldStampAutogenDone({ remainingNonCurrent: remainingAfter, generatedThisRun: targeted })
    } else if (targeted > 0) {
      const allTargets = dash.rows.filter((r) => r.status !== 'current').map((r) => r.detachmentId)
      const targetIds = allTargets.slice(0, cap)
      const nameById = new Map(dash.rows.map((r) => [r.detachmentId, r.name]))
      const { summary } = await runDdoBulkGeneration(supabase, {
        targetIds, nameById, actorId: null, runType: 'cron',
        scopeLabel: `Auto-generate (${targetIds.length} of ${allTargets.length})`,
        issuedDate: today, periodMonth: today.slice(0, 7),
      })
      generated = summary.generated
      skippedEmpty = summary.skippedEmpty
      failed = summary.failed.length
      dash = await loadDdoDashboard(supabase) // refresh statuses after autogen
      remainingAfter = dash.rows.filter((r) => r.status !== 'current').length
      stamped = shouldStampAutogenDone({ remainingNonCurrent: remainingAfter, generatedThisRun: generated })
      if (stamped) await sb.from('app_settings').upsert({ key: RUN_KEY, value: today }, { onConflict: 'key' })
    } else {
      // willRun but nothing to target → drained; stamp to avoid re-running today.
      remainingAfter = 0
      stamped = true
      await sb.from('app_settings').upsert({ key: RUN_KEY, value: today }, { onConflict: 'key' })
    }
  }

  // ── Digest + second reminder (share one registry kill-switch) ────────────
  const nonCurrent = dash.rows.filter((r) => r.status !== 'current')
  let registryEnabled = false
  if (fireDigestDay || fireReminderDay) {
    const { data: reg } = await sb.from('notification_registry')
      .select('enabled').eq('source', 'admin').eq('key', DIGEST_KIND).maybeSingle()
    registryEnabled = reg?.enabled === true
  }

  const reasonFor = (fireDay: boolean): string =>
    !fireDay ? 'not a configured day (or already sent today)'
      : !registryEnabled ? 'registry kill-switch off'
      : nonCurrent.length === 0 ? 'no overdue sites'
      : 'would fire'

  const digestWillFire = fireDigestDay && registryEnabled && nonCurrent.length > 0
  const reminderWillFire = fireReminderDay && registryEnabled && nonCurrent.length > 0
  let digestFired = false, reminderFired = false

  // Digest cadence dial (owner-tunable, PR4): evaluated ONCE per run, before
  // either send site, because this cron may fire BOTH the initial digest and
  // the second reminder in the SAME invocation under the SAME registry kind
  // (ddo.overdue_digest) — claiming per-call-site would let the first burn
  // the second's slot for no reason (same per-kind-not-per-callsite doctrine
  // as the leads digest's shared funnels). 'off'/'held' suppress the EMAIL
  // leg only, merged into the existing global-pause restrictChannels (which
  // already wins if set — a paused agency stays paused regardless of cadence).
  // The slot is given back after both sends when neither emailed anyone and neither threw (#1996).
  const digestRun = createDigestRunCadence('admin', DIGEST_KIND)
  let cadenceRestrict: ('in_app' | 'email')[] | undefined
  let cadenceHeld = false
  if (!dryRun && (digestWillFire || reminderWillFire)) {
    const gate = await digestRun.gate()
    cadenceRestrict = gate.send ? undefined : ['in_app']
    cadenceHeld = !gate.send && gate.reason === 'held'
  }
  const emailChannels: ('in_app' | 'email')[] | undefined = restrictChannels ?? cadenceRestrict

  // A delivery failure must not advance the dedupe date (the next run retries), but it must not skip the per-client emails below either:
  // it is recorded here and thrown after them (#2208).
  const deliveryFailures: string[] = []
  const markSent = async (key: string) => {
    const { error: upsertErr } = await sb.from('app_settings').upsert({ key, value: today }, { onConflict: 'key' })
    if (upsertErr) deliveryFailures.push(`app_settings cursor upsert failed (code ${upsertErr.code ?? 'unknown'})`)
  }
  // notifyAdmins swallows a failed admin_notifications insert; report it instead of marking the digest as sent.
  // An email-only digest whose email nobody holds is not delivered either (#3196).
  const notDelivered = (res: AdminDeliveryFacts) => !adminNoticeDelivered(res)
  // A held cadence slot with no channel left for this run (email-only kind) delivered nothing and is another run's claim: retain the date, no failure (#3196).
  const heldNoChannel = (res: AdminDeliveryFacts) => cadenceHeld && heldWithoutChannel(res, { send: false, reason: 'held' }, { inAppOnly: !!restrictChannels })
  const notDeliveredText = (res: AdminDeliveryFacts) => res.inAppExpected ? 'ddo_overdue_digest: in-app notification was not written' : 'ddo_overdue_digest: email notification was not delivered'

  if (!dryRun && fireDigestDay && registryEnabled) {
    let delivered = true
    if (nonCurrent.length > 0) {
      const { title, body } = buildOverdueDigestMessage(nonCurrent, 'initial')
      const res = await digestRun.send(() => notifyAdmins({ allFailed: 'queue', type: DIGEST_KIND, priority: 'high', title, body, payload: { count: nonCurrent.length, date: today }, restrictChannels: emailChannels, idempotencyBase: `${DIGEST_KIND}:${today}:initial` }))
      if (heldNoChannel(res)) {
        delivered = false
      } else if (notDelivered(res)) {
        delivered = false
        deliveryFailures.push(notDeliveredText(res))
      } else {
        await sb.from('app_settings').upsert({ key: DIGEST_COUNT_KEY, value: String(nonCurrent.length) }, { onConflict: 'key' })
        digestFired = true
      }
    }
    if (delivered) await markSent(FIRED_KEY)
  }

  if (!dryRun && fireReminderDay && registryEnabled) {
    let delivered = true
    if (nonCurrent.length > 0) {
      const { title, body } = buildOverdueDigestMessage(nonCurrent, 'reminder')
      const res = await digestRun.send(() => notifyAdmins({ allFailed: 'queue', type: DIGEST_KIND, priority: 'high', title, body, payload: { count: nonCurrent.length, date: today, reminder: true }, restrictChannels: emailChannels, idempotencyBase: `${DIGEST_KIND}:${today}:reminder` }))
      if (heldNoChannel(res)) {
        delivered = false
      } else if (notDelivered(res)) {
        delivered = false
        deliveryFailures.push(notDeliveredText(res))
      } else {
        await sb.from('app_settings').upsert({ key: REMINDER_COUNT_KEY, value: String(nonCurrent.length) }, { onConflict: 'key' })
        reminderFired = true
      }
    }
    if (delivered) await markSent(REMINDER_KEY)
  }
  await digestRun.finish()

  // ── Per-client cadence auto-email ──────────────────────────────────────────
  // On each client's day, ensure the current-month DDO exists (generate-if-
  // missing) then email it. Idempotent via last_email_status='sent'; capped +
  // drains across the 6h runs. Pause (global/client/site) always wins.
  const [masterOn, emailCap] = await Promise.all([
    getDdoAutoEmailMaster(supabase),
    getDdoEmailMax(supabase),
  ])
  const cadAllDue = selectCadenceTargets(dash.rows, {
    today, masterOn, globalPaused: emailPaused, cap: Number.MAX_SAFE_INTEGER,
  })
  const cadTargets = cadAllDue.slice(0, emailCap)
  let cadGenerated = 0, cadEmailed = 0, cadFailed = 0, cadNoRecipient = 0

  if (!dryRun && masterOn && cadTargets.length > 0) {
    // 1. Generate-if-missing for capped targets without a current DDO.
    const missingIds = cadTargets.filter((r) => !r.hasCurrentDdo).map((r) => r.detachmentId)
    if (missingIds.length > 0) {
      const nameById = new Map(dash.rows.map((r) => [r.detachmentId, r.name]))
      const { summary } = await runDdoBulkGeneration(supabase, {
        targetIds: missingIds, nameById, actorId: null, runType: 'cron',
        scopeLabel: `Cadence auto-email generate (${missingIds.length})`,
        issuedDate: today, periodMonth: today.slice(0, 7),
      })
      cadGenerated = summary.generated
    }
    // 2. Email the targets' current DDOs. loadDdosToEmail does its own fresh
    //    loadDdoDashboard internally, so the just-generated current DDOs resolve
    //    without an extra scan here. It also resolves recipient + pause embeds;
    //    emailDdos re-checks pause and stamps/audits.
    const targetDetIds = cadTargets.map((r) => r.detachmentId)
    const ddos = await loadDdosToEmail(supabase, { mode: 'selected', detachmentIds: targetDetIds })
    const results = await emailDdos(supabase, ddos, null, emailPaused)
    const sum = summarizeDdoEmailResults(results)
    cadEmailed = sum.sent
    cadFailed = sum.failed.length
    cadNoRecipient = sum.noRecipient
  }

  if (deliveryFailures.length > 0) throw new Error(deliveryFailures.join('; '))

  return {
    today, dryRun,
    autogen: { enabled, willRun: willRunAutogen, nonCurrentBefore, cap, targeted, generated, skippedEmpty, failed, remainingAfter, stamped },
    digest: { willFire: digestWillFire, nonCurrent: nonCurrent.length, fired: digestFired, reason: reasonFor(fireDigestDay) },
    reminder: { willFire: reminderWillFire, nonCurrent: nonCurrent.length, fired: reminderFired, reason: reasonFor(fireReminderDay) },
    cadence: {
      masterOn,
      candidates: cadAllDue.length,
      cap: emailCap,
      targeted: cadTargets.length,
      generated: cadGenerated,
      emailed: cadEmailed,
      failed: cadFailed,
      noRecipient: cadNoRecipient,
    },
  }
}

// app/api/cron/medical-docs-digest/route.ts
//
// Vercel-Cron (Sun 22:00 UTC = Mon 06:00 PHT) weekly medical 201 digest.
// Two jobs in one run:
//   1. Always — the admin "state of the medical world" digest (APE/Chest PA)
//      to medical-classified admins + the owner.
//   2. On the LAST weekly run of each month only — the per-detachment
//      supervisor nudge for next month's clinic cohort, behind a month-keyed
//      CAS claim so a manual re-fire cannot double-send.
//
// Bearer auth, admin-client guard, heartbeat and run-outcome recording live in
// withCronHealth. Email gating follows the manhour-drift-digest pattern: the
// registry enabled/channels check short-circuits the whole run, and
// digestCadenceGate holds only the EMAIL leg (in-app always arrives).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { medicalDocsDigest } from '@/lib/cron-health/registry'
import { todayPHT } from '@/lib/datetime/pht'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { digestCadenceGate, releaseCadenceWhenNoEmail } from '@/lib/notifications/digest-cadence'
import { claimEmailThrottle, releaseEmailThrottle } from '@/lib/notifications/email-throttle'
import { loadMedicalWorldState, medicalTypeIds } from '@/lib/doc201/medical-reader'
import { buildMedicalDigest } from '@/lib/doc201/medical-digest'
import { planClinicNudge, clinicMonthClaimKey, CLINIC_CLAIM_SECONDS } from '@/lib/doc201/clinic-month'
import { runClinicMonthNudge } from '@/lib/doc201/clinic-month-fanout'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Reads the due-by-month RPC + two paginated view scans, then fans out to
// ~50-100 supervisors once a month — match the sibling digests' budget.
export const maxDuration = 300

const KIND = 'document.medical_digest'

export const GET = withCronHealth(medicalDocsDigest, async (sb) => {
  // Owner kill-switch — a disabled registry row skips the whole run.
  const { data: reg } = await sb
    .from('notification_registry')
    .select('enabled')
    .eq('source', 'admin')
    .eq('key', KIND)
    .maybeSingle()
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }

  const today = todayPHT()
  // Freshness now rides ALONG with the world state (loadMedicalWorldState
  // resolves it): an export that drops the APE / Chest PA columns leaves these
  // counts frozen at the previous import, and every medical surface — this
  // digest, the dashboard card, the clinic PDF, the ICS — has to say so from
  // the same read rather than each issuing its own.
  const [world, { idByKey }] = await Promise.all([
    loadMedicalWorldState(sb, today),
    medicalTypeIds(sb),
  ])

  const digest = buildMedicalDigest({
    thisMonth: world.thisMonth,
    nextMonth: world.nextMonth,
    overdue: world.overdue,
    dueThisMonth: world.dueThisMonth,
    dueNextMonth: world.dueNextMonth,
    topDetachments: world.topDetachments,
    pendingRenewals: world.pendingRenewals,
    typeIdByKey: idByKey,
    medicalBasis: world.medicalFreshness,
    newestAsOf: world.newestAsOf,
  })

  let sent = false
  if (digest) {
    // Holds the EMAIL leg only — the in-app broadcast always fires. Safe here
    // because the digest recomputes world-state every run (no accumulation
    // window to drop, unlike document.expiry_digest).
    const gate = await digestCadenceGate('admin', KIND)
    const res = await notifyAdmins({
      // allFailed: a WEEKLY digest recomputed from live figures: a released slot would only be re-sent by the next weekly run, as a new snapshot,
      // so a short provider outage would lose this week's email. Queue it; the queued copy keeps the cadence slot held.
      allFailed: 'queue',
      type: KIND,
      priority: 'medium',
      title: digest.title,
      body: digest.body,
      payload: {
        overdue: world.overdue.total,
        dueThisMonth: world.dueThisMonth.total,
        pendingRenewals: world.pendingRenewals.total,
      },
      restrictChannels: gate.send ? undefined : ['in_app'],
      // Stable per PHT day (#1995): a same-day retry after the released slot reuses each recipient's provider key.
      idempotencyBase: `${KIND}:${today}`,
    })
    // The gate claimed the cadence slot BEFORE the send: give it back when no email went out (kind disabled, 0 recipients, every send failed),
    // so a retry can still email (#1996). NOT when notifyAdmins threw: an email may already have left, so the slot stays held.
    await releaseCadenceWhenNoEmail('admin', KIND, gate, res)
    sent = true
  }

  // Month-end supervisor nudge. The claim is taken BEFORE the fan-out so a
  // retry after a partial failure still cannot re-notify the detachments that
  // already received it.
  //
  // Two ways in. `scheduled` is the intended month-end send. `catch-up` fires
  // early the FOLLOWING month and targets that month's own cohort — it exists
  // because the nudge used to hinge on a single run a year-round: miss that one
  // Monday (outage, failed deploy) and the month went by in silence. The claim
  // does the de-duplication: when the scheduled send already ran, its claim is
  // still held and the catch-up simply doesn't fire. Nothing is sent twice.
  let clinic = { detachments: 0, guards: 0, errors: 0 }
  let clinicClaimed = false
  const plan = planClinicNudge(today)
  if (plan) {
    // Scheduled runs target next month; a catch-up targets the current one.
    // Reuse world.nextMonth on the scheduled path so the notification and the
    // digest above cannot disagree about which cohort "next month" means.
    const targetMonth = plan.mode === 'scheduled' ? world.nextMonth : plan.targetMonth
    const clinicClaimKey = clinicMonthClaimKey('supervisor', targetMonth)
    // claimEmailThrottle fails OPEN on RPC error (documented on the helper for
    // the per-recipient throttle, where a granted duplicate costs one extra
    // email). Here the cost is different: a granted duplicate claim re-fans-out
    // to ~50-100 supervisors, not one recipient. Accepted for now — the claim
    // RPC is the same one every other cron in this codebase already trusts.
    clinicClaimed = await claimEmailThrottle(clinicClaimKey, CLINIC_CLAIM_SECONDS)
    if (clinicClaimed) {
      try {
        clinic = await runClinicMonthNudge(sb, targetMonth)
      } catch (e) {
        // Release the claim before re-throwing so withCronHealth still records
        // this run as failed, but a retry (this run's own, or the following
        // week's catch-up) can re-claim and actually fan out. Safe:
        // runClinicMonthNudge wraps every
        // notifySupervisors call in a per-detachment try/catch, so this
        // function can only throw from its two SETUP reads (medicalTypeIds,
        // fetchAllRows) — i.e. strictly BEFORE any notification has been
        // sent. Releasing here can never cause a double-send.
        await releaseEmailThrottle(clinicClaimKey)
        throw e
      }
    }
  }

  const degraded = clinic.errors > 0
  return {
    digestSent: sent,
    // Visible in cron-health: a run whose medical numbers came from an older
    // import than the newest 201 list is worth being able to see after the fact.
    medicalAsOf: world.medicalFreshness
      .map((t) => `${t.key}:${t.dataAsOf ?? 'never'}`).join(','),
    overdue: world.overdue.total,
    dueThisMonth: world.dueThisMonth.total,
    dueNextMonth: world.dueNextMonth.total,
    clinicMonthRun: clinicClaimed,
    // `catch-up` here means the month-end run was missed and this run covered
    // for it — worth seeing in cron-health rather than inferring from silence.
    clinicMonthMode: plan?.mode ?? null,
    clinicDetachments: clinic.detachments,
    clinicGuards: clinic.guards,
    ...(degraded ? {
      degraded: true,
      degraded_detail: `clinic-month nudge: ${clinic.errors} detachment(s) failed to notify`,
    } : {}),
  }
})

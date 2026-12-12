// The body of the hourly "still Initial after 24 hours" reminder (app/api/cron/beyond-12-initial-overdue). Server-only; no authorization of its
// own (the cron wrapper checks the bearer secret).
//
// Order matters (plan 2026-11-17-beyond-12-audit-reminder, section 5):
//   1. NEVER claim while delivery is off: the supervisor kill switch on, or BOTH kinds muted, returns { skipped } before the claim function runs
//      (a claim marks the report for good). One kind muted on purpose = a choice: claim, send the enabled leg only.
//   2. beyond12_claim_overdue_initials(25) marks and returns the reports (service role only; one claim per report).
//   3. Per report, two legs. Departments: notifyBeyond12 with onlyIfNone (a retry never doubles). Filer: strict (notifySupervisors registryOnly),
//      de-duplicated by an exists-check on supervisor_notifications. A report whose enabled leg FAILED to write is RELEASED
//      (beyond12_release_initial_reminder) so the next hour retries it; the run is then degraded. A failed registry or recipient LOOKUP counts as a
//      failed write (registryOnly makes notifySupervisors throw, caught below). "Nobody to send to" (inactive filer, an admin who
//      filed it, no detachment, the kill switch flipped mid-run) is a deliberate skip, logged, never retried and never broadened to anyone else.
//   Delivery is at-least-once per leg (de-duplicated, so about once); a crash after the claim loses that batch (accepted, at most 25 reports).
import 'server-only'

import type { AdminNotifyResult } from '@/lib/notifications/admin-notify'
import { killSwitchActive } from '@/lib/notifications/dispatch'
import { isNotificationEnabledStrict } from '@/lib/notifications/registry'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { notifyBeyond12 } from './notify'
import type { Beyond12ReportType } from './types'
import { adminNoticeDelivered } from '@/lib/notifications/notice-delivered'

export const DEPARTMENT_KIND = 'beyond_12_initial_overdue'
export const FILER_KIND = 'beyond_12_initial_overdue_filer'
export const CLAIM_LIMIT = 25
export const FILER_TITLE = 'Your Beyond 12 report is still Initial'
export const FILER_BODY = 'It was filed more than 24 hours ago. Complete it as Final, or update it.'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = any
type Claimed = { report_id: string; filer_id: string | null; det_id: string | null; kind: string | null; filed_at: string }
type FilerProfile = { id: string; roles: string[] | null; status: string | null }

const reportTypeOf = (v: unknown): Beyond12ReportType | null => (v === 'beyond_12_hours' || v === 'unmanned_post' ? v : null)

/** Did the department leg do what it owed? A muted kind (a choice) and a channel that expects no in-app row owe nothing, unless that email-only
 *  channel failed with nobody holding the email (#3196); null = it threw. */
function departmentLegWritten(res: AdminNotifyResult | null): boolean {
  if (!res) return false
  if (res.skipped === 'disabled') return true
  return adminNoticeDelivered(res)
}

type FilerOutcome = 'sent' | 'skipped' | 'failed'

async function filerLeg(sb: Sb, row: Claimed, profile: FilerProfile | null | undefined, profilesKnown: boolean): Promise<FilerOutcome> {
  if (!row.filer_id) { console.warn('[beyond12-reminder] filer leg skipped: no filer', { reportId: row.report_id }); return 'skipped' }
  if (!row.det_id) { console.warn('[beyond12-reminder] filer leg skipped: no detachment', { reportId: row.report_id }); return 'skipped' }
  if (!profilesKnown) return 'failed' // the filer lookup failed: cannot tell who this is, so try again next hour
  const roles = profile?.roles ?? []
  if (!profile || profile.status !== 'active' || !(roles.includes('supervisor') || roles.includes('sa'))) {
    // inactive, gone, or an admin who filed it (admins already get the department notice when they sit in a department)
    console.warn('[beyond12-reminder] filer leg skipped: filer is not an active supervisor or SA', { reportId: row.report_id })
    return 'skipped'
  }
  try {
    // A retry after a failed department leg must not send the filer a second copy.
    const { data: existing, error: existsErr } = await sb.from('supervisor_notifications').select('id')
      .eq('kind', FILER_KIND).eq('recipient_user_id', row.filer_id).eq('payload->>report_id', row.report_id).limit(1)
    if (!existsErr && Array.isArray(existing) && existing.length > 0) return 'sent'
    const res = await notifySupervisors({
      allFailed: 'queue',
      type: FILER_KIND,
      // Stable per report: the hourly replay after a failed inbox insert shares one provider key with a copy already in the email-retry queue.
      idempotencyBase: `${FILER_KIND}:${row.report_id}`,
      priority: 'medium',
      detachmentId: row.det_id,
      title: FILER_TITLE,
      body: FILER_BODY,
      payload: { report_id: row.report_id, report_type: row.kind, stage: 'initial' },
      filerUserId: row.filer_id,
      registryOnly: true,
    })
    if (res.inAppExpected && res.inAppWritten) return 'sent'
    if (res.inAppExpected) return 'failed'
    console.warn('[beyond12-reminder] filer leg not delivered: kind off, kill switch, or no registry recipient', { reportId: row.report_id })
    return 'skipped'
  } catch (error) {
    console.error('[beyond12-reminder] filer notice failed', { reportId: row.report_id, error })
    return 'failed'
  }
}

export async function runBeyond12InitialReminder(sb: Sb): Promise<Record<string, unknown>> {
  if (killSwitchActive('supervisor')) return { skipped: true, reason: 'The supervisor notification kill switch is on, so nothing was claimed.' }
  const [departmentOn, filerOn] = await Promise.all([
    isNotificationEnabledStrict('admin', DEPARTMENT_KIND),
    isNotificationEnabledStrict('supervisor', FILER_KIND),
  ])
  if (!departmentOn && !filerOn) return { skipped: true, reason: 'Both reminder kinds are switched off, so nothing was claimed.' }

  const { data, error } = await sb.rpc('beyond12_claim_overdue_initials', { p_limit: CLAIM_LIMIT })
  if (error) {
    console.error('[beyond12-reminder] claim failed', { code: error.code, error })
    throw new Error('Beyond 12 reminder claim failed')
  }
  const rows = (Array.isArray(data) ? data : []) as Claimed[]
  if (rows.length === 0) return { claimed: 0, department_notified: 0, filer_notified: 0, filer_skipped: 0, released: 0 }

  // One read for every filer in the batch (at most CLAIM_LIMIT ids).
  let profiles = new Map<string, FilerProfile>()
  let profilesKnown = true
  if (filerOn) {
    const filerIds = [...new Set(rows.map((r) => r.filer_id).filter((v): v is string => !!v))]
    const { data: people, error: peopleErr } = await sb.from('profiles').select('id, roles, status').in('id', filerIds)
    if (peopleErr || !Array.isArray(people)) {
      console.error('[beyond12-reminder] filer lookup failed', { code: peopleErr?.code, error: peopleErr })
      profilesKnown = false
    } else {
      profiles = new Map((people as FilerProfile[]).map((p) => [p.id, p]))
    }
  }

  let departmentNotified = 0
  let filerNotified = 0
  let filerSkipped = 0
  const failed: string[] = []
  for (const row of rows) {
    let ok = true
    if (departmentOn) {
      const res = await notifyBeyond12({
        type: 'beyond_12_initial_overdue', reportId: row.report_id, detachmentId: row.det_id, reportType: reportTypeOf(row.kind), stage: 'initial', onlyIfNone: true,
      })
      if (departmentLegWritten(res)) departmentNotified += 1
      else ok = false
    }
    if (filerOn) {
      const outcome = await filerLeg(sb, row, row.filer_id ? profiles.get(row.filer_id) : null, profilesKnown)
      if (outcome === 'sent') filerNotified += 1
      else if (outcome === 'skipped') filerSkipped += 1
      else ok = false
    }
    if (!ok) failed.push(row.report_id)
  }

  let released = 0
  if (failed.length > 0) {
    const { data: n, error: releaseErr } = await sb.rpc('beyond12_release_initial_reminder', { p_ids: failed })
    if (releaseErr) console.error('[beyond12-reminder] release failed', { code: releaseErr.code, error: releaseErr })
    else released = typeof n === 'number' ? n : failed.length
  }
  return {
    claimed: rows.length, department_notified: departmentNotified, filer_notified: filerNotified, filer_skipped: filerSkipped, released,
    ...(failed.length > 0
      ? { degraded: true, degraded_detail: failed.length + ' Beyond 12 reminder(s) were not delivered; ' + released + ' released to retry next run' }
      : {}),
  }
}

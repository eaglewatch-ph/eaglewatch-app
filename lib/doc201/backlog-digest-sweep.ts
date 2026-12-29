// lib/doc201/backlog-digest-sweep.ts
// I/O for the weekly 201 standing-backlog digest. The wording is pure
// (backlog-digest.ts); this module only reads and dispatches.
//
// No ledger, no cursor, no stamping — deliberately. This is a standing
// picture, so every run restates the current position and a missed week
// simply means one missed restatement (contrast the daily reminder sweep,
// whose reminded_thresholds ledger is exactly why the standing backlog went
// silent in the first place). The cron's own weekly schedule is the cadence.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { getNotificationMetaStrict, isNotificationEnabledStrict } from '@/lib/notifications/registry'
import { createDigestRunCadence, digestCadenceGate, releaseCadenceWhenNoEmail } from '@/lib/notifications/digest-cadence'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { markDigestDelivered, releaseDigestClaim, takeDigestClaim, type DigestClaim } from './digest-claims'
import { DOC201_DOC_KEYS, DOC201_LESC_KEY, type Doc201GridKey } from './expiry'
import { loadAllLicenceRows, parseLicenceListParams } from './licence-list'
import {
  buildSupervisorBacklogDigests, BACKLOG_TREND_DAYS,
  type BacklogRow, type BacklogTrend,
} from './backlog-digest'
import {
  OFFSCREEN_DIGEST_KIND, buildOffScreenDigest, isoWeekKey, lastCompletedWeek, toOffScreenChange, type OffScreenChange,
} from './license-offscreen'
import { adminNoticeDelivered } from '@/lib/notifications/notice-delivered'

export const DOC201_BACKLOG_DIGEST_KIND = 'doc201.expired_backlog_digest'

/**
 * Every currently-expired 201 document on active staff, with no renewal
 * awaiting review.
 *
 * Includes the security licence (LESC), which lives on
 * `employees.license_expiry_date` rather than in employee_document_records.
 * The licence rows come from the Licences list's own read (see the licence
 * leg below) so the digest's count and the list it links to agree; the
 * builder turns them into one count line, not per-guard chase lines.
 */
export async function loadExpiredBacklog(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  today: string,
): Promise<BacklogRow[]> {
  const INACTIVE = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const docRows = await fetchAllRows<any>(() => (admin as any)
    .from('employee_document_records')
    .select(`id, employee_id, expiry_date,
             document_types!document_type_id!inner(key),
             employees!employee_id!inner(full_name, status, detachment_id)`)
    .in('document_types.key', DOC201_DOC_KEYS as unknown as string[])
    .not('expiry_date', 'is', null)
    .lt('expiry_date', today)
    .is('pending_renewal_id', null))

  const rows: BacklogRow[] = docRows
    .filter((r) => !INACTIVE.has(r.employees?.status))
    .map((r) => ({
      employeeId: r.employee_id as string,
      guardName: (r.employees?.full_name as string) ?? 'Guard',
      detachmentId: (r.employees?.detachment_id as string | null) ?? null,
      docKey: r.document_types.key as Doc201GridKey,
      expiryDate: r.expiry_date as string,
    }))

  // ── Licence leg ───────────────────────────────────────────────────────
  // The EXACT population of the Licences list the digest's count line links to (`?tab=licences&window=expired&pending=0`): PR 1's
  // loadAllLicenceRows over doc201_licence_due_rows — active staff, a renewal in review excluded, a markerless pending submission counted
  // (it is on the list, flagged). It pages in chunks of LICENCE_EXPORT_CHUNK (no 1,000-row cap) and never sends an id list. A failed read
  // omits the licence rows (so the digest has no count line) rather than failing the whole digest: the document lines are the chase list.
  try {
    const licences = await loadAllLicenceRows(
      admin, today, parseLicenceListParams({ window: 'expired', pending: '0' }, today), { all: true },
    )
    for (const e of licences) {
      if (!e.licenceExpiryDate) continue // type guard: window=expired never lists a guard without a date
      rows.push({
        employeeId: e.employeeId,
        guardName: e.fullName ?? 'Guard',
        detachmentId: e.detachmentId,
        docKey: DOC201_LESC_KEY,
        expiryDate: e.licenceExpiryDate,
      })
    }
  } catch (error) {
    console.error('[doc201-backlog-digest] licence count read failed', { code: 'licence_count_read', error })
  }

  return rows
}

/**
 * Every detachment's expired-document count now and `BACKLOG_TREND_DAYS` ago,
 * in ONE call.
 *
 * Deliberately not the per-detachment `doc201_expired_history` in a loop: this
 * digest sends one message per detachment (~244 of them), and that function
 * re-scans employee_document_records and recomputes the latest_renewed
 * DISTINCT ON every call. Grouping by detachment inside the query is one scan
 * for the whole run.
 *
 * Returns an EMPTY map on failure rather than throwing — a digest without its
 * trend line is still the week's chase list, which is the part supervisors act
 * on. (Contrast the import-reminder cron, where a degrade-to-null reader
 * produced a false "never imported" and the reader was made to throw: there
 * the missing data WAS the message.)
 */
export async function loadBacklogTrend(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  today: string,
): Promise<Map<string, BacklogTrend>> {
  const out = new Map<string, BacklogTrend>()
  const { data, error } = await admin.rpc('doc201_expired_backlog_by_detachment', {
    p_prev: addDaysPHT(today, -BACKLOG_TREND_DAYS),
    p_today: today,
  })
  if (error) {
    console.error('[doc201-backlog-digest] trend read failed', { error })
    return out
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of (data ?? []) as any[]) {
    if (!r.det_id) continue
    out.set(r.det_id as string, {
      prev: Number(r.prev_count) || 0,
      current: Number(r.current_count) || 0,
    })
  }
  return out
}

/**
 * The licence changes made without the 201 screens (doc201_license_changes, writer 'other') in the last COMPLETED PHT week
 * [start, endExclusive), for the weekly HR notice. THROWS on a failed read (the orchestrator turns that into "send nothing",
 * never a count of 0). Own `id desc` order with `tiebreak: null` (R-17); the guard is embedded with the explicit FK (h26).
 */
export async function loadOffScreenLastWeek(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  week: { start: string; endExclusive: string },
): Promise<OffScreenChange[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = await fetchAllRows<any>(
    () => admin
      .from('doc201_license_changes')
      .select('id, employee_id, old_expiry, new_expiry, changed_at, employees!employee_id(full_name, guard_code)')
      .eq('writer', 'other')
      .gte('changed_at', phtDayBoundsUtc(week.start).gteUtc)
      .lt('changed_at', phtDayBoundsUtc(week.endExclusive).gteUtc)
      .order('id', { ascending: false }),
    1000,
    { tiebreak: null },
  )
  return raw.map(toOffScreenChange)
}

/** doc201_digest_claims.kind of the HR licence-change notice (the overdue digest uses 'overdue_digest'); window_key = the ISO week reported. */
export const OFFSCREEN_CLAIM_KIND = 'license_offscreen_digest'

export type OffScreenClaim = DigestClaim

/**
 * Takes the once-per-reporting-week claim of the HR notice through doc201_digest_claim_take (lib/doc201/digest-claims.ts): exactly one of
 * any number of concurrent runs gets 'claimed'; a delivered week answers already_sent; an undelivered claim younger than the stale window
 * answers in_progress, and an older one (its run died, or its release failed) is reclaimed. THROWS on an error: the orchestrator turns that
 * into "send nothing".
 */
export async function claimOffScreenWeek(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  week: string,
): Promise<OffScreenClaim> {
  try {
    return await takeDigestClaim(admin, OFFSCREEN_CLAIM_KIND, week)
  } catch {
    throw new Error('licence off-screen claim failed')
  }
}

/** Gives the claim back after a failed send. Token-fenced, and only an undelivered claim is deleted. THROWS on an error. */
export async function releaseOffScreenWeek(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  week: string,
  token: string,
): Promise<void> {
  try {
    await releaseDigestClaim(admin, OFFSCREEN_CLAIM_KIND, week, token)
  } catch {
    throw new Error('licence off-screen claim release failed')
  }
}

/** Stamps the claim delivered after the notice went out. Returns false when the token no longer owns an undelivered row. THROWS on an error. */
export async function markOffScreenDelivered(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  week: string,
  token: string,
): Promise<boolean> {
  try {
    return await markDigestDelivered(admin, OFFSCREEN_CLAIM_KIND, week, token)
  } catch {
    throw new Error('licence off-screen claim delivered mark failed')
  }
}

export type OffScreenDigestResult = {
  /** sent = notice delivered; none = nothing to report (count 0); already_sent = the week was delivered by an earlier run;
   *  in_progress = another run holds an undelivered claim younger than the stale window (probably mid-send; not a failure);
   *  disabled = the registry kind is switched off (nothing sent and no claim kept: either seen at the gate before anything was read or
   *  claimed, or reported by delivery after the claim, which is then released; a deliberate state, not a failure);
   *  read_failed / send_failed = nothing (or not everything) went out. */
  status: 'sent' | 'none' | 'already_sent' | 'in_progress' | 'disabled' | 'read_failed' | 'send_failed'
  /** Changes in the last completed week (0 when the read failed: the count is unknown, nothing is claimed). */
  count: number
  /** status 'sent' only: the notice WENT OUT but the claim could not be stamped delivered. The week stays reclaimable, so a manual re-run
   *  after the stale window could send it again (a possible duplicate beats a lost notice). Cron health shows this as degraded. */
  deliveredMarkFailed?: boolean
}

export type OffScreenDigestDeps = {
  today: string
  /** The admin registry kind is on. A disabled kind is never sent, so it must not take the week's claim either (a re-enabled kind could then never deliver that week). */
  isEnabled: () => Promise<boolean>
  loadRows: (week: { start: string; endExclusive: string }) => Promise<OffScreenChange[]>
  /** Resolves to `{ skipped: 'disabled' }` when delivery found the kind switched off and sent nothing (the week's claim is then released); any other value = delivered. THROWS on a failed send. */
  sendDigest: (d: { title: string; body: string; payload: Record<string, unknown>; week: string }) => Promise<void | { skipped: 'disabled' }>
  /** The once-per-ISO-week claim (key = the reported week, e.g. 2026-W46), taken after the read found changes and before the send. */
  claimWeek: (week: string) => Promise<OffScreenClaim>
  /** Gives the claim back after a failed send (token-fenced). */
  releaseWeek: (week: string, token: string) => Promise<void>
  /** Stamps the claim delivered once the notice really went out. false / a throw = could not be stamped (the result then carries deliveredMarkFailed). */
  markDelivered: (week: string, token: string) => Promise<boolean>
}

/**
 * The weekly HR notice: read the last completed PHT week's off-screen licence changes and send ONE admin-registry notice, only when
 * there is at least one, and only once per reported week (a week-keyed claim taken before the send, marked delivered after it and released
 * on a failed send, so a re-run the same week neither double-sends nor loses a notice that failed; a claim whose run died or whose release
 * failed is reclaimed after the stale window). NEVER throws: a failed read logs a constant message and sends nothing (never "0 changes"), a failed send is
 * reported. Constant log text only (h14).
 */
export async function runOffScreenDigestWithDeps(deps: OffScreenDigestDeps): Promise<OffScreenDigestResult> {
  // Fail closed: if the registry cannot be read we cannot tell whether the kind is on, so send and claim nothing and report it as failed.
  try {
    if (!(await deps.isEnabled())) return { status: 'disabled', count: 0 }
  } catch (e) {
    console.error('[doc201-backlog-digest] licence off-screen registry read failed', { error: e })
    return { status: 'send_failed', count: 0 }
  }
  const week = lastCompletedWeek(deps.today)
  let rows: OffScreenChange[]
  try {
    rows = await deps.loadRows(week)
  } catch (e) {
    console.error('[doc201-backlog-digest] licence off-screen read failed', { error: e })
    return { status: 'read_failed', count: 0 }
  }
  const digest = buildOffScreenDigest(rows, week)
  if (!digest) return { status: 'none', count: 0 }
  const weekKey = isoWeekKey(week.start)
  let claim: OffScreenClaim
  try {
    claim = await deps.claimWeek(weekKey)
  } catch (e) {
    console.error('[doc201-backlog-digest] licence off-screen claim failed', { error: e })
    return { status: 'send_failed', count: rows.length }
  }
  if (claim.status === 'already_sent') return { status: 'already_sent', count: rows.length }
  if (claim.status === 'in_progress') return { status: 'in_progress', count: rows.length }
  let delivered: void | { skipped: 'disabled' }
  try {
    delivered = await deps.sendDigest({ ...digest, week: weekKey })
  } catch (e) {
    console.error('[doc201-backlog-digest] licence off-screen notice failed', { error: e })
    try {
      await deps.releaseWeek(weekKey, claim.token)
    } catch (re) {
      console.error('[doc201-backlog-digest] licence off-screen claim release failed', { error: re })
    }
    return { status: 'send_failed', count: rows.length }
  }
  // The claim is marked delivered ONLY when something was delivered. Delivery found the kind switched off (a toggle since the gate, or a
  // stale registry view): nothing went out, so give the week back (this releases the week claim; the email cadence slot, if the wrapper took
  // one, is given back by the wrapper). A later run after re-enabling can then still send it.
  if (delivered && delivered.skipped === 'disabled') {
    try {
      await deps.releaseWeek(weekKey, claim.token)
    } catch (re) {
      console.error('[doc201-backlog-digest] licence off-screen claim release failed', { error: re })
      return { status: 'send_failed', count: rows.length }
    }
    return { status: 'disabled', count: rows.length }
  }
  // Delivered: stamp the claim. A failure here is NOT a failed send (the notice went out): log, report sent, and flag it.
  let marked = false
  try {
    marked = await deps.markDelivered(weekKey, claim.token)
  } catch (e) {
    console.error('[doc201-backlog-digest] licence off-screen claim delivered mark failed', { error: e })
  }
  if (!marked) {
    console.error('[doc201-backlog-digest] licence off-screen notice went out but the claim is not marked delivered; a re-run after the stale window could send it again')
    return { status: 'sent', count: rows.length, deliveredMarkFailed: true }
  }
  return { status: 'sent', count: rows.length }
}

export type BacklogDigestDeps = {
  today: string
  loadRows: () => Promise<BacklogRow[]>
  loadTrend?: () => Promise<Map<string, BacklogTrend>>
  sendDigest: (detachmentId: string, d: { title: string; body: string }) => Promise<void>
  /** The weekly HR licence-change notice (A6). Runs AFTER the supervisor digests and cannot stop them. Omit = not sent. */
  offScreen?: Omit<OffScreenDigestDeps, 'today'>
}

export type BacklogDigestResult = {
  /** Overdue documents scanned across the whole company. */
  scanned: number
  /** Distinct guards carrying them. */
  guards: number
  /** Detachments that have a backlog at all. */
  detachments_with_backlog: number
  /** Detachments successfully notified. */
  detachments: number
  errors: number
  /** The HR licence-change notice for the last completed week; absent when the run was not asked to send it. */
  license_offscreen?: OffScreenDigestResult
}

/** Orchestrator: read → per-detachment digest. One failing detachment does
 *  not abort the rest — a site whose supervisors cannot be resolved must not
 *  cost every other site its weekly digest. The HR licence notice is independent
 *  of the supervisor steps in BOTH directions: a rejected backlog read still lets
 *  it run (the run then fails with that read error), and it cannot stop them. */
export async function runBacklogDigestWithDeps(deps: BacklogDigestDeps): Promise<BacklogDigestResult> {
  // Both reads are independent — run them together rather than in series, and settle them: a rejected read must not skip the HR step.
  const [rowsRes, trendRes] = await Promise.allSettled([
    deps.loadRows(),
    deps.loadTrend ? deps.loadTrend() : Promise.resolve(new Map<string, BacklogTrend>()),
  ])
  if (rowsRes.status === 'rejected' || trendRes.status === 'rejected') {
    const failure = rowsRes.status === 'rejected' ? rowsRes.reason : (trendRes as PromiseRejectedResult).reason
    if (deps.offScreen) {
      const hr = await runOffScreenDigestWithDeps({ today: deps.today, ...deps.offScreen })
      console.error('[doc201-backlog-digest] supervisor backlog read failed; the licence notice step still ran', { licenseOffscreen: hr })
    }
    throw failure
  }
  const rows = rowsRes.value
  const trend = trendRes.value
  const digests = buildSupervisorBacklogDigests(rows, deps.today, trend)

  let errors = 0
  let sent = 0
  for (const [detId, d] of digests) {
    try {
      await deps.sendDigest(detId, { title: d.title, body: d.body })
      sent++
    } catch (e) {
      errors++
      console.error('[doc201-backlog-digest] detachment failed', { detachmentId: detId, error: e })
    }
  }
  // Separate step: it never throws, so a failure here (or in the supervisor loop above) cannot cost the other its send.
  const license_offscreen = deps.offScreen
    ? await runOffScreenDigestWithDeps({ today: deps.today, ...deps.offScreen })
    : undefined
  return {
    scanned: rows.length,
    guards: new Set(rows.map((r) => r.employeeId)).size,
    detachments_with_backlog: digests.size,
    detachments: sent,
    errors,
    ...(license_offscreen ? { license_offscreen } : {}),
  }
}

/** Real-deps wrapper used by the weekly cron route. */
export async function runDoc201BacklogDigest(): Promise<BacklogDigestResult> {
  const admin = createAdminClient()
  const today = todayPHT()

  // Digest cadence dial (owner-tunable). Claimed LAZILY and MEMOIZED: this
  // kind fires once per detachment in a loop, and claiming per-detachment
  // would let the first detachment burn the last one's slot for the same kind
  // in the same run. The slot is given back at the end of the run when no detachment's email went out and no send threw (#1996).
  const supRun = createDigestRunCadence('supervisor', DOC201_BACKLOG_DIGEST_KIND)
  const weekKey = isoWeekKey(today)

  return runBacklogDigestWithDeps({
    today,
    loadRows: () => loadExpiredBacklog(admin, today),
    loadTrend: () => loadBacklogTrend(admin, today),
    sendDigest: async (detachmentId, { title, body }) => {
      await supRun.send((g) => notifySupervisors({
        allFailed: 'queue',
        inboxVia: 'daily-summary',
        type: DOC201_BACKLOG_DIGEST_KIND,
        priority: 'medium',
        detachmentId,
        title,
        body,
        payload: {},
        restrictChannels: g.send ? undefined : ['in_app'],
        // Stable per ISO week and site: a retry after the slot was released cannot email a supervisor twice (#1995).
        idempotencyBase: `${DOC201_BACKLOG_DIGEST_KIND}:${weekKey}:${detachmentId}`,
      }))
    },
    offScreen: {
      // Error-checked read that throws (the run then fails closed); getNotificationMeta swallows a failed SELECT into an enabled default.
      isEnabled: () => isNotificationEnabledStrict('admin', OFFSCREEN_DIGEST_KIND),
      loadRows: (week) => loadOffScreenLastWeek(admin, week),
      claimWeek: (week) => claimOffScreenWeek(admin, week),
      releaseWeek: (week, token) => releaseOffScreenWeek(admin, week, token),
      markDelivered: (week, token) => markOffScreenDelivered(admin, week, token),
      sendDigest: async ({ title, body, payload, week }) => {
        // Strict full-table read FIRST (refreshes the shared memo, throws when the registry cannot be read). It must come before the cadence
        // gate: the gate reads leniently (last good copy) and claims the 167 h email slot, and a strict failure after that would leave the
        // slot held while only the week claim is released, so the retry would send in-app only. Reading first means a failed read throws with
        // no slot held, and the gate and notifyAdmins decide on the same fresh memo (no fail-open past a configured 'off' on a cold instance).
        await getNotificationMetaStrict('admin', OFFSCREEN_DIGEST_KIND)
        // Same cadence dial as the supervisor digests, keyed on the admin registry kind (unset = the cron's own weekly schedule).
        const g = await digestCadenceGate('admin', OFFSCREEN_DIGEST_KIND)
        const res = await notifyAdmins({
          allFailed: 'queue',
          type: OFFSCREEN_DIGEST_KIND,
          priority: 'medium',
          title,
          body,
          payload,
          restrictChannels: g.send ? undefined : ['in_app'],
          // Stable per reported week (#1995): the slot is released below when no email was accepted, and a lost provider response is
          // indistinguishable from "nothing left", so a same-week retry reuses each recipient's key and Resend delivers it once.
          // The key also hashes the payload, so a retry whose content changed is sent (a possible duplicate), never rejected (a lost notice);
          // the exception is a recipient who already holds a pending or delivered copy in the email retry queue: the notifier skips them (#3172).
          idempotencyBase: `${OFFSCREEN_DIGEST_KIND}:${week}`,
          // Holding the week claim: a failed registry read must throw (claim released, send_failed), not send in-app only and keep the claim.
          strictRegistry: true,
        })
        // The cadence gate above claimed the kind-level email slot BEFORE the send. Give it back whenever no email went out (kind disabled
        // inside notifyAdmins, 0 recipients, every send failed): otherwise the retry (or the next week's run, for a delivered in-app-only
        // week) finds it held and sends in-app only (#1953, #1919). Done BEFORE the in-app-row throw below so a failed run frees it too.
        // NOT when notifyAdmins itself threw (no result): the email leg may already have gone out, so the slot stays held.
        await releaseCadenceWhenNoEmail('admin', OFFSCREEN_DIGEST_KIND, g, res)
        if (res.skipped === 'disabled') return { skipped: 'disabled' as const }
        if (!adminNoticeDelivered(res)) throw new Error(res.inAppExpected ? 'licence off-screen in-app row was not written' : 'licence off-screen email was not delivered')
      },
    },
  }).finally(() => supRun.finish())
}

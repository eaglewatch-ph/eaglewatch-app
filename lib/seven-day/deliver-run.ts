// The body of the seven-day-deliver cron: (1) run the database delivery (seven_day_deliver) until it has nothing left, is busy, errors, or has run 5 times;
// then write the day-6 notices (seven_day_notify_upcoming); (2) the email sweep for the notices an admin turned email on for. Per-email failures are counted, never thrown (the run succeeded; the unsent rows retry next run).
// A row is CLAIMED (claim-email-send.ts: a conditional lease on email_retry_at) before its checks (the recipient's access, and that the notice is still true) and send, so two overlapping sweeps that read the same row send it once: the sweep that loses
// the claim sends nothing and counts the row as skipped (the total still adds up; nothing is stamped or charged). A claim that errors sends nothing and counts as failed (read again next run).
import { sendEmail } from '@/lib/notifications/email'
import { outboxOutcome } from '@/lib/notifications/outbox-outcome'
import { logEmailSend } from '@/lib/notifications/email-log'
import { emailableKindsForRows } from '@/lib/notifications/emailable-kinds'
import { getNotificationMetaStrict } from '@/lib/notifications/registry'
import { isAdminRole } from '@/lib/roles'
import { ACTIONABLE_EVIDENCE } from '@/lib/fatigue/fatigue-rules'
import { addDaysPHT, eachDayPHT, todayPHT } from '@/lib/datetime/pht'
import { SEVEN_DAY_NOTICE_EVENTS } from './notice-copy'
import { buildSevenDayNoticeEmail } from '@/lib/notifications/templates'
import { notificationIdempotencyKey } from '@/lib/notifications/idempotency'
import { MAX_EMAIL_ATTEMPTS, emailRetryDueFilter } from '@/lib/notifications/email-retry-policy'
import { recordEmailFailure } from '@/lib/notifications/record-email-failure'
import { claimEmailSend, releaseEmailClaim } from '@/lib/notifications/claim-email-send'

const MAX_DELIVER_CALLS = 5
const DELIVER_LIMIT = 200
const EMAIL_BATCH = 50

type DeliverResult = { busy?: boolean; events?: number; notices?: number; skipped_backlog?: number; skipped_disabled?: number; gave_up?: number; gave_up_events?: number[]; errors?: string[] }
type Person = { email: string | null; status: string | null }
type Row = { id: string; recipient_id: string; kind: string; payload: Record<string, unknown> | null; email_attempts?: number | null; created_at?: string | null }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function deliverSevenDayNotices(sb: any): Promise<{ events: number; notices: number; skipped_backlog: number; skipped_disabled: number; gave_up: number; gave_up_events: number[]; errors: string[]; calls: number; busy: boolean }> {
  const total = { events: 0, notices: 0, skipped_backlog: 0, skipped_disabled: 0, gave_up: 0, gave_up_events: [] as number[], errors: [] as string[], calls: 0, busy: false }
  for (let i = 0; i < MAX_DELIVER_CALLS; i++) {
    const { data, error } = await sb.rpc('seven_day_deliver', { p_limit: DELIVER_LIMIT })
    if (error) throw new Error('seven_day_deliver failed')
    total.calls++
    const r = (data ?? {}) as DeliverResult
    if (r.busy) { total.busy = true; break }
    total.events += r.events ?? 0
    total.notices += r.notices ?? 0
    total.skipped_backlog += r.skipped_backlog ?? 0
    total.skipped_disabled += r.skipped_disabled ?? 0
    total.gave_up += r.gave_up ?? 0
    total.gave_up_events.push(...(r.gave_up_events ?? []))
    if ((r.errors ?? []).length > 0) { total.errors.push(...(r.errors ?? [])); break }
    if ((r.events ?? 0) === 0) break
  }
  return total
}

/** The notice to a site's SA that a guard is on day 6 of straight duty. The database picks the guards and writes each notice once. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function notifyUpcoming(sb: any): Promise<{ notices: number; guards: number; no_sa: number; disabled?: boolean }> {
  const { data, error } = await sb.rpc('seven_day_notify_upcoming')
  if (error) throw new Error('seven_day_notify_upcoming failed')
  const r = (data ?? {}) as { notices?: number; guards?: number; no_sa?: number; disabled?: boolean }
  return { notices: r.notices ?? 0, guards: r.guards ?? 0, no_sa: r.no_sa ?? 0, ...(r.disabled ? { disabled: true } : {}) }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stamp(sb: any, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const { error } = await sb.from('notifications').update({ email_sent_at: new Date().toISOString() }).in('id', ids)
  if (error) throw new Error('stamping email_sent_at failed')
}

// Stamp EVERY unsent seven-day notice whose kind is not in `keep` (all of them when `keep` is empty), however many there are: silence must not build a backlog that a later
// switch-on would email. Returns how many rows it stamped.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stampUnsentExcept(sb: any, keep: string[]): Promise<number> {
  let q = sb.from('notifications').update({ email_sent_at: new Date().toISOString() }).like('kind', 'seven_day.%').is('email_sent_at', null)
  if (keep.length > 0) q = q.not('kind', 'in', `(${keep.map((k) => `"${k}"`).join(',')})`)
  const { data, error } = await q.select('id')
  if (error) throw new Error('stamping email_sent_at failed')
  return (data ?? []).length
}

// Which database access rule built a notice's audience (seven_day_deliver_group, seven_day_notify_upcoming): the same rule is asked again before every send, first try or retry, because a notice queued while
// an email send kept erroring must not reach a login whose access was revoked meanwhile. `repeat` has no per-site rule: its audience is the discipline classification, read fresh from the recipient's profile row right before the send (the batch read is older than every send before it).
// Access is only half of it: stillActionable then asks whether what the notice says is still true.
const SITE_SA_KINDS = new Set(['seven_day.created', 'seven_day.restored', 'seven_day.site_changed', 'seven_day.overdue', 'seven_day.upcoming'])
const APPROVER_KINDS = new Set(['seven_day.submitted', 'seven_day.resubmitted', 'seven_day.advance_submitted', 'seven_day.advance_resubmitted', 'seven_day.advance_applied'])
const READER_KINDS = new Set(['seven_day.approved', 'seven_day.returned', 'seven_day.rejected', 'seven_day.reopened', 'seven_day.voided'])
// the "give the reason" notices (seven_day_deliver_group builds them from the days still pending_sa / returned)
const REASON_KINDS = new Set(['seven_day.created', 'seven_day.restored', 'seven_day.site_changed', 'seven_day.overdue'])

/** true = still entitled (or no rule applies), false = access is gone (settle the row, send nothing); throws when the check itself cannot be answered (the row stays for a retry). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stillEntitled(sb: any, n: Row): Promise<boolean> {
  const p = n.payload ?? {}
  // a payload without a site is sent to the database as null, which every helper answers with "no access"
  const det = typeof p.detachment_id === 'string' ? p.detachment_id : null
  let res: { data: unknown; error: unknown }
  if (SITE_SA_KINDS.has(n.kind)) {
    res = await sb.rpc('seven_day_user_is_site_sa', { p_user: n.recipient_id, p_detachment_id: det })
  } else if (APPROVER_KINDS.has(n.kind)) {
    res = await sb.rpc('seven_day_user_is_approver', { p_user: n.recipient_id })
  } else if (READER_KINDS.has(n.kind)) {
    // the notice lists the exact decided work dates (days of one notice need not be consecutive): each of them must be readable, dated coverage can cover some and not others.
    // A notice queued before the list existed has only its first and last date: every calendar day between them is checked (the stricter reading); a missing end falls back to the one that exists.
    const listed = Array.isArray(p.work_dates) ? p.work_dates.filter((d): d is string => typeof d === 'string') : []
    const ends = [p.first_work_date, p.last_work_date].filter((d): d is string => typeof d === 'string')
    const span = ends.length === 2 ? eachDayPHT(ends[0], ends[1]) : []
    const dates = listed.length > 0 ? [...new Set(listed)] : span.length > 0 ? span : [...new Set(ends)]
    res = { data: true, error: null }
    for (const d of dates.length > 0 ? dates : [null]) {
      res = await sb.rpc('seven_day_user_can_read', { p_user: n.recipient_id, p_detachment_id: det, p_work_date: d })
      if (res.error || res.data !== true) break
    }
  } else if (n.kind === 'seven_day.repeat') {
    // the discipline audience of seven_day_deliver_group: the `discipline` admin classification, or the `discipline` manager classification AND an admin-tier role (isAdminRole = has_admin_tier_role)
    const { data: prof, error: profErr } = await sb.from('profiles').select('status, roles, admin_classifications, manager_classifications').eq('id', n.recipient_id).maybeSingle()
    if (profErr) throw new Error('checking recipient access errored')
    const q = prof as { status: string | null; roles: string[] | null; admin_classifications: string[] | null; manager_classifications: string[] | null } | null
    return !!q && q.status === 'active' && ((q.admin_classifications ?? []).includes('discipline') || ((q.manager_classifications ?? []).includes('discipline') && isAdminRole(q.roles)))
  } else {
    return true
  }
  if (res.error) throw new Error('checking recipient access errored')
  return res.data === true
}

/** The guards of a `created` notice with each one's own dates, or null when the payload cannot say who they all are (an older payload, or a list cut at 20: `more` > 0). */
function noticeGuards(p: Record<string, unknown>): { guard_id: string; first_work_date: string; last_work_date: string }[] | null {
  if (p.more !== 0 || !Array.isArray(p.guards) || p.guards.length === 0) return null
  const whole = p.guards.every((g) => typeof g?.guard_id === 'string' && typeof g.first_work_date === 'string' && typeof g.last_work_date === 'string')
  return whole ? p.guards : null
}

/** false = what the notice says is no longer true (settle the row, send nothing); throws when a read errors (the row stays for a retry). A kind with no rule, and a payload without the fields its rule needs, count as still true. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stillActionable(sb: any, n: Row): Promise<boolean> {
  const p = n.payload ?? {}
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null)
  const guard = str(p.guard_id)
  const det = str(p.detachment_id)
  const first = str(p.first_work_date)

  if (n.kind === 'seven_day.upcoming') {
    // `first` is the expected 7th day; "today is that day" alone is fine (a night duty of day 6 can still be running past midnight). Asked again, as in seven_day_notify_upcoming: no 7th duty yet, day 6 still
    // present at this site (the live rows), a six-day streak with an observed start still ending on day 6 there (the streak view, which can lag the live rows by 5 minutes), and no advance request
    if (!guard || !det || !first) return true
    if (todayPHT() > first) return false
    const before = addDaysPHT(first, -1)
    const { data: duties, error } = await sb.from('dtr_entries').select('work_date, detachment_id').eq('guard_id', guard).eq('status', 'present').in('work_date', [before, first])
    if (error) throw new Error('checking the day-6 duty errored')
    const present = (duties ?? []) as { work_date: string; detachment_id: string | null }[]
    // day 7 has started, or day 6 was corrected away or moved to another site
    if (present.some((d) => d.work_date === first) || !present.some((d) => d.work_date === before && d.detachment_id === det)) return false
    // an earlier duty corrected away leaves day 6 in place but ends the streak the notice speaks of
    const { data: streak, error: streakErr } = await sb.from('v_dtr_duty_streak_current').select('guard_id').eq('guard_id', guard).eq('current_duty_streak', 6).eq('latest_work_date', before)
      .eq('detachment_id', det).in('streak_start_evidence', ACTIONABLE_EVIDENCE).limit(1)
    if (streakErr) throw new Error('checking the duty streak errored')
    if ((streak ?? []).length === 0) return false
    const { data: asked, error: askedErr } = await sb.from('seven_day_advance_requests').select('id').eq('guard_id', guard).eq('expected_date', first).not('status', 'in', '("expired","used")').limit(1)
    if (askedErr) throw new Error('checking the advance request errored')
    return (asked ?? []).length === 0
  }

  if (REASON_KINDS.has(n.kind)) {
    const last = str(p.last_work_date)
    // a notice's days need not be consecutive: its exact dates when the payload lists them, else (an older payload) every date from the first to the last
    const dates = Array.isArray(p.work_dates) ? p.work_dates.filter((d): d is string => typeof d === 'string') : []
    // one `created` notice covers several guards (its guard_id is only the first of them) and is told apart from another notice of the same site and dates by its own guard list
    const oneGuard = n.kind !== 'seven_day.created'
    const guards = oneGuard ? null : noticeGuards(p)
    if (!det || !first || !last || !n.created_at || (oneGuard && !guard)) return true
    // pending_since up to the notice: a day returned after it is a new waiting period with its own notice
    let q = sb.from('seven_day_duties').select('guard_id, work_date').eq('detachment_id', det).in('status', ['pending_sa', 'returned']).lte('pending_since', n.created_at)
    q = dates.length > 0 ? q.in('work_date', dates) : q.gte('work_date', first).lte('work_date', last)
    if (oneGuard) q = q.eq('guard_id', guard)
    else if (guards) q = q.in('guard_id', guards.map((g) => g.guard_id))
    // with a guard list every match is read: each day counts only within its own guard's dates
    const { data: waiting, error } = await (guards ? q : q.limit(1))
    if (error) throw new Error('checking the waiting days errored')
    const days = (waiting ?? []) as { guard_id: string; work_date: string }[]
    return guards ? days.some((d) => guards.some((g) => g.guard_id === d.guard_id && d.work_date >= g.first_work_date && d.work_date <= g.last_work_date)) : days.length > 0
  }

  return true
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function sweepSevenDayEmails(sb: any): Promise<{ sent: number; failed: number; skipped: number; gave_up: number; total: number }> {
  // email off for the whole environment (the flag, or no key outside production): stamp everything so the backlog never grows. A missing key IN production is not silence:
  // sendEmail reports it as a failure, the rows stay unstamped (and are NOT charged an attempt, see below) and go out once the key is back.
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true' || (!process.env.RESEND_API_KEY && process.env.NODE_ENV !== 'production')) {
    const n = await stampUnsentExcept(sb, [])
    return { sent: 0, failed: 0, skipped: n, gave_up: 0, total: n }
  }
  // kinds whose email channel is off (the default for these kinds): stamp ALL their unsent rows (not only the first batch), never send. The STRICT registry read throws when the
  // settings cannot be read, so the rows stay for the next run instead of being taken for an administrator's opt-out.
  const emailable = await emailableKindsForRows(
    SEVEN_DAY_NOTICE_EVENTS.map((e) => `seven_day.${e}`),
    (k) => getNotificationMetaStrict('personal', k),
  )
  let skipped = await stampUnsentExcept(sb, [...emailable])
  let sent = 0
  let failed = 0
  let gaveUp = 0

  // a row whose send failed is parked (email_attempts / email_retry_at, see email-retry-policy.ts): rows at the attempt limit or not yet due are not read, and fresh rows come before retried ones,
  // so failing rows can no longer fill the batch and block every newer notice
  const { data, error } = await sb
    .from('notifications')
    .select('id, recipient_id, kind, payload, email_attempts, created_at')
    .like('kind', 'seven_day.%')
    .is('email_sent_at', null)
    .lt('email_attempts', MAX_EMAIL_ATTEMPTS)
    .or(emailRetryDueFilter(new Date()))
    .order('email_attempts', { ascending: true })
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(EMAIL_BATCH)
  if (error) throw new Error('reading unsent seven-day notices failed')
  const toSend = ((data ?? []) as Row[]).filter((r) => emailable.has(r.kind))
  if (toSend.length === 0) return { sent, failed, skipped, gave_up: gaveUp, total: skipped }

  const ids = [...new Set(toSend.map((r) => r.recipient_id))]
  const personById = new Map<string, Person>()
  // pii-read: service-role — the delivery cron passes the service-role client
  const { data: people, error: pErr } = await sb.from('profiles').select('id, email, status').in('id', ids)
  if (pErr) throw new Error('reading recipient addresses failed')
  for (const p of (people ?? []) as (Person & { id: string })[]) personById.set(p.id, p)
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  for (const n of toSend) {
    const person = personById.get(n.recipient_id)
    // a notice that waited (an errored send, a long queue) must not reach a login that was deactivated meanwhile: stamp it, send nothing
    if (person && person.status !== 'active') {
      skipped++
      await stamp(sb, [n.id])
      continue
    }
    // claim the row before anything that can write to it (a check records a failure when it errors): the sweep that loses the claim touches nothing, so it cannot overwrite the
    // winner's lease or give up a row the winner delivers. From here every exit stamps the row, records a failure (which replaces the lease) or, for a missing key, releases the claim
    const claim = await claimEmailSend(sb, n)
    if (claim.status === 'lost') {
      skipped++
      continue
    }
    if (claim.status === 'error') {
      failed++
      continue
    }
    // since the notice was queued, the access it was built for may be gone (a role, a section right or the site scope revoked), or what it says may no longer be true: settle the row, send nothing
    let wanted: boolean
    try {
      wanted = (await stillEntitled(sb, n)) && (await stillActionable(sb, n))
    } catch {
      failed++
      console.error('[cron/seven-day-deliver] check before send errored', { notificationId: n.id })
      if ((await recordEmailFailure(sb, n)).gaveUp) gaveUp++
      continue
    }
    if (!wanted) {
      skipped++
      await stamp(sb, [n.id])
      continue
    }
    const to = person?.email
    if (!to) {
      skipped++
      await logEmailSend({ to: `(user ${n.recipient_id})`, source: 'personal', kind: n.kind, status: 'suppressed', reason: 'no_address' })
      await stamp(sb, [n.id])
      continue
    }
    const { subject, html } = buildSevenDayNoticeEmail(n, { appUrl, recipientId: n.recipient_id })
    // one email per (notice kind, event, recipient): the provider collapses a retry whose first attempt was in fact accepted
    const eventId = typeof n.payload?.event_id === 'number' || typeof n.payload?.event_id === 'string' ? String(n.payload.event_id) : n.id
    const result = await sendEmail({
      to, subject, html,
      log: { source: 'personal', kind: n.kind },
      throttle: { source: 'personal', kind: n.kind },
      idempotencyKey: notificationIdempotencyKey(`${n.kind}:${eventId}`, n.recipient_id, subject, html, to),
    })
    const outcome = outboxOutcome(result)
    if (outcome.bucket === 'sent') sent++
    else if (outcome.bucket === 'skipped') skipped++
    else {
      failed++
      console.error('[cron/seven-day-deliver] email send failed', { notificationId: n.id })
      // no key in production = the whole channel is down (the sweep returned early outside production): it is counted (the run is degraded) but not charged to the row, or a long
      // outage would use up the 5 attempts of every queued notice and drop them for good
      if (process.env.RESEND_API_KEY) {
        if ((await recordEmailFailure(sb, n)).gaveUp) gaveUp++
      } else {
        await releaseEmailClaim(sb, n, claim.lease)
      }
    }
    if (outcome.stamp) await stamp(sb, [n.id])
  }
  return { sent, failed, skipped, gave_up: gaveUp, total: skipped + sent + failed }
}

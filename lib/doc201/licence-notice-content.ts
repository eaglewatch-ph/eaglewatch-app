// PURE wording for the security licence notices (PR 2 of the licence chip design; the TS half of the daily licence sweep).
// The facts come from doc201_licence_notice_context.members (only members valid on the delivery day); this file words them, picks the link
// and builds the email. It never throws: a guard notice with no member falls back to date-free text.
//   - IN-APP bodies are worded at delivery, so their lines carry a relative day count ("11 days ago"). The EMAIL body never does: a frozen
//     email can go out a day or two after it was worded, so it carries dates only.
//   - The in-app body stays within the RPC's 2,000 characters ("…and N more — see the Licences list."); the email lists every member.
//   - Kinds are registry-mandatory: no opt-out wording or reads anywhere here.
import { diffDaysPHT } from '@/lib/datetime/pht'
import type { TrainingOfficer } from './training-officer'

export type { TrainingOfficer }
/** `expired_on_duty` (migration 20261227100200): the DAILY note to supervisors / HR about a posted person whose licence is expired or has no date. */
export type LicenceStage = 'expiring' | 'expired' | 'expired_on_duty'
export type LicenceRecipientRole = 'guard' | 'supervisor' | 'hr'
export type LicenceNoticeMember = {
  employeeId: string
  guardName: string
  guardCode: string | null
  detachmentName: string | null
  /** YYYY-MM-DD; null only for the `expired_on_duty` stage (no licence date on file). */
  licenceExpiryDate: string | null
}

/** Registry kind per recipient role and stage: personal + supervisor share a key, HR (the admin inbox) has its own. */
export const LICENCE_NOTICE_KEYS: Record<LicenceRecipientRole, Partial<Record<LicenceStage, string>>> = {
  guard: { expiring: 'doc201.licence_expiring', expired: 'doc201.licence_expired' }, // the guard has no on-duty notice
  supervisor: { expiring: 'doc201.licence_expiring', expired: 'doc201.licence_expired', expired_on_duty: 'doc201.licence_expired_on_duty' },
  hr: {
    expiring: 'doc201.licence_expiring_no_supervisor', expired: 'doc201.licence_expired_no_supervisor',
    expired_on_duty: 'doc201.licence_expired_on_duty_no_supervisor',
  },
}

export type LicenceNoticeContent = {
  title: string
  body: string
  href: string
  emailSubject: string
  emailHtml: (appUrl: string | null) => string
}

type LicenceNoticeInput = {
  stage: LicenceStage
  role: LicenceRecipientRole
  members: LicenceNoticeMember[]
  /** PHT day key the notice is worded on. */
  today: string
  detachmentId: string | null
  officer: TrainingOfficer
  /** Oversight `expired` rows only: true = the pool's full weekly line-up, false = the short "N more / New this week" notice. */
  lineup: boolean
  /** Greeting of the email ("Hi Ana,"); absent = "Hello,". */
  recipientName?: string | null
}

const TITLE_MAX = 200
const BODY_MAX = 2000
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const GUARD_RENEWED = 'send a photo of the renewed licence in My Documents and give the hard copy of the LESP documents to the office (the office keeps it).'
const SUPERVISOR_RENEWED = 'file a photo of the renewed licence from the Licences list and have the guard give the hard copy of the LESP documents to the office (the office keeps it).'

/** "2026-11-03" -> "3 Nov 2026". Pure string math on a date-only key (no Date, no timezone). */
function dmy(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  if (!m) return iso
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function clip(s: string): string {
  return s.length > TITLE_MAX ? `${s.slice(0, TITLE_MAX - 1)}…` : s
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many
}

export function officerSentence(o: TrainingOfficer): string {
  if (!o.phone) return 'Contact the office for assistance.'
  return o.name
    ? `Contact the training officer, ${o.name} (${o.phone}), for assistance.`
    : `Contact the training officer (${o.phone}) for assistance.`
}

/** A PH number as a tel: target (+63…), or null when it cannot be read as one. */
function telHref(phone: string): string | null {
  const d = phone.replace(/[^\d+]/g, '')
  if (/^\+\d{8,15}$/.test(d)) return `tel:${d}`
  if (/^0\d{10}$/.test(d)) return `tel:+63${d.slice(1)}`
  if (/^63\d{10}$/.test(d)) return `tel:+${d}`
  return null
}

function officerHtml(o: TrainingOfficer): string {
  if (!o.phone) return escapeHtml(officerSentence(o))
  const tel = telHref(o.phone)
  const phone = tel ? `<a href="${escapeHtml(tel)}">${escapeHtml(o.phone)}</a>` : escapeHtml(o.phone)
  return o.name
    ? `Contact the training officer, ${escapeHtml(o.name)} (${phone}), for assistance.`
    : `Contact the training officer (${phone}) for assistance.`
}

function sortMembers(ms: LicenceNoticeMember[]): LicenceNoticeMember[] {
  // a missing date sorts last (the SQL context orders the same way)
  return [...ms].sort((a, b) =>
    (a.licenceExpiryDate ?? '9999-12-31').localeCompare(b.licenceExpiryDate ?? '9999-12-31') || a.guardName.localeCompare(b.guardName) || a.employeeId.localeCompare(b.employeeId))
}

/** "expired 3 Nov 2026 (11 days ago)" / "expires today" / "expires 14 Dec 2026 (in 30 days)"; `relative` false drops the count (email). */
function when(m: LicenceNoticeMember, stage: LicenceStage, today: string, relative: boolean): string {
  if (m.licenceExpiryDate == null) return 'no licence date on file'
  const date = dmy(m.licenceExpiryDate)
  if (stage === 'expired' || stage === 'expired_on_duty') {
    const n = diffDaysPHT(m.licenceExpiryDate, today)
    return `expired ${date}${relative && n > 0 ? ` (${n} ${plural(n, 'day', 'days')} ago)` : ''}`
  }
  const n = diffDaysPHT(today, m.licenceExpiryDate)
  if (n <= 0) return 'expires today'
  return `expires ${date}${relative ? ` (in ${n} ${plural(n, 'day', 'days')})` : ''}`
}

function memberLine(m: LicenceNoticeMember, i: LicenceNoticeInput, relative: boolean): string {
  const who = m.guardCode ? `${m.guardName} (${m.guardCode})` : m.guardName
  const where = i.role === 'hr' ? ` · ${m.detachmentName ?? 'No detachment'}` : ''
  return `• ${who} — ${when(m, i.stage, i.today, relative)}${where}`
}

function listHref(i: LicenceNoticeInput): string {
  const window = i.stage === 'expired' || i.stage === 'expired_on_duty' ? 'expired' : '30'
  if (i.role === 'guard') return '/dashboard/documents'
  if (i.role === 'hr') return `/dashboard/admin/deployment/expiring-files?tab=licences&window=${window}&pending=0`
  const det = i.detachmentId ? `&det=${encodeURIComponent(i.detachmentId)}` : ''
  return `/dashboard/supervisors-portal/expiring-files?tab=licences${det}&window=${window}&pending=0`
}

function guardParts(i: LicenceNoticeInput): { title: string; lead: string[]; renewed: string } {
  const m = i.members[0]
  if (i.stage === 'expired') {
    return {
      title: 'Your security licence has expired',
      lead: [
        `Your security licence expired${m?.licenceExpiryDate ? ` on ${dmy(m.licenceExpiryDate)}` : ''}.`,
        'You cannot continue duty until the licence is processed.',
      ],
      renewed: `If your licence is already renewed: ${GUARD_RENEWED}`,
    }
  }
  const today = !m?.licenceExpiryDate || m.licenceExpiryDate <= i.today
  const on = m?.licenceExpiryDate ? dmy(m.licenceExpiryDate) : ''
  return {
    title: today ? 'Your security licence expires today' : `Your security licence expires on ${on}`,
    lead: [
      "Renew it now so you don't have to come off duty.",
      today ? 'Your security licence expires today.' : `Your security licence expires on ${on}.`,
    ],
    renewed: `Once renewed: ${GUARD_RENEWED}`,
  }
}

function oversightTitle(i: LicenceNoticeInput, n: number): string {
  if (i.stage === 'expired_on_duty') {
    const head = `${n} ${plural(n, 'person', 'people')} on duty with an expired security licence`
    return i.role === 'hr' ? `No supervisor: ${head}` : head
  }
  const more = i.stage === 'expired' && !i.lineup
  const what = i.stage === 'expired' ? 'an expired security licence' : 'a security licence about to expire'
  const head = `${n} ${more ? 'more ' : ''}${plural(n, 'guard', 'guards')} with ${what}`
  return i.role === 'hr' ? `No supervisor: ${head}` : head
}

export function buildLicenceNoticeContent(i: LicenceNoticeInput): LicenceNoticeContent {
  const members = sortMembers(i.members)
  const href = listHref(i)
  const officerText = officerSentence(i.officer)
  const greeting = i.recipientName ? `Hi ${i.recipientName},` : 'Hello,'

  let title: string
  let body: string
  let htmlBlocks: string[]

  if (i.role === 'guard') {
    const g = guardParts({ ...i, members })
    title = g.title
    body = [...g.lead, officerText, g.renewed].join(' ')
    htmlBlocks = [`<p>${[...g.lead.map(escapeHtml), officerHtml(i.officer), escapeHtml(g.renewed)].join(' ')}</p>`]
  } else {
    title = oversightTitle(i, members.length)
    const opening = i.stage === 'expired' && !i.lineup ? 'New this week:' : null
    const onDuty = i.stage === 'expired_on_duty'
    const closing = onDuty
      ? 'They are still on duty. Renew the licence or take them off duty.'
      : i.stage === 'expired'
        ? 'They cannot continue duty until the licence is processed.'
        : "They need to renew it so they don't have to come off duty."
    const renewed = onDuty ? null : `If a licence is already renewed: ${SUPERVISOR_RENEWED}`
    const tail = `\n\n${[closing, officerText, ...(renewed ? [renewed] : [])].join(' ')}`
    const head = opening ? `${opening}\n` : ''
    const allLines = members.map((m) => memberLine(m, i, true))
    let lines = allLines
    // The in-app body must fit the RPC limit: keep as many lines as fit and say how many are left.
    if (head.length + allLines.join('\n').length + tail.length > BODY_MAX) {
      const moreLine = (left: number) => `…and ${left} more — see the Licences list.`
      let kept = allLines.length
      const size = () => head.length + allLines.slice(0, kept).join('\n').length + 1 + moreLine(allLines.length - kept).length + tail.length
      while (kept > 0 && size() > BODY_MAX) kept--
      lines = [...allLines.slice(0, kept), moreLine(allLines.length - kept)]
    }
    body = `${head}${lines.join('\n')}${tail}`
    htmlBlocks = [
      ...(opening ? [`<p>${escapeHtml(opening)}</p>`] : []),
      `<ul>${members.map((m) => `<li>${escapeHtml(memberLine(m, i, false).replace(/^• /, ''))}</li>`).join('')}</ul>`,
      `<p>${[escapeHtml(closing), officerHtml(i.officer), ...(renewed ? [escapeHtml(renewed)] : [])].join(' ')}</p>`,
    ]
  }

  title = clip(title)
  return {
    title,
    body,
    href,
    emailSubject: title,
    emailHtml: (appUrl) =>
      `<p>${escapeHtml(greeting)}</p>${htmlBlocks.join('')}` +
      (appUrl
        ? `<p><a href="${escapeHtml(`${appUrl.replace(/\/$/, '')}${href}`)}" style="display:inline-block;padding:10px 16px;` +
          `background:#4F46E5;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">Open in the app</a></p>`
        : ''),
  }
}

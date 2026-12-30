// Pure, client-safe rules of the "Employees with no login" list: who is on it, what is said about each
// person, the URL filters, and who a "Send invites" click really e-mails. The reads are in the page's data.ts.
import { ADMIN_LINK_NOTE, INVITE_DISCIPLINE_STATUSES, inviteEmailProblem, needsAdminLink } from '@/lib/training/bulk-invite'
import { applyCohortFilter } from '@/lib/employees/list-filter'
import { EMPLOYEE_TRAINING_ONLY_STATUS_IN_LIST, PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import type { EmployeeType } from '@/types/master-lists'

/** No primary login and no additional one. `linked_user_ids` can be NULL, `{}` or hold NULL elements. */
export function hasNoLogin(userId: string | null | undefined, linked: (string | null)[] | null | undefined): boolean {
  return !userId && !(linked ?? []).some(Boolean)
}

/** Narrows an `employees` query to who belongs on the list: current, field workforce. Office staff are outside the
 *  field cohort by type, whatever their status says (as on the Employees list). */
export function onNoLoginList<T>(query: T): T {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return applyCohortFilter((query as any)
    .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
    .not('status', 'in', EMPLOYEE_TRAINING_ONLY_STATUS_IN_LIST), 'field') as T
}

export const INVITE_STATES = ['never', 'waiting', 'expired', 'used'] as const
export type InviteState = (typeof INVITE_STATES)[number]
export const INVITE_STATE_LABELS: Record<InviteState, string> = {
  never: 'Never invited',
  waiting: 'Invited, waiting',
  expired: 'Invite expired',
  used: 'Invite used, no login now',
}

/** A live invite wins (its latest expiry); else one that was opened and linked once; else expired. */
export function inviteStateFor(
  invites: { consumed_at: string | null; expires_at: string }[],
  now: number,
): { state: InviteState; expiresAt: string | null } {
  const live = invites
    .filter((i) => !i.consumed_at && Date.parse(i.expires_at) > now)
    .sort((a, b) => Date.parse(b.expires_at) - Date.parse(a.expires_at))[0]
  if (live) return { state: 'waiting', expiresAt: live.expires_at }
  if (invites.length === 0) return { state: 'never', expiresAt: null }
  return { state: invites.some((i) => i.consumed_at) ? 'used' : 'expired', expiresAt: null }
}

export interface NoLoginRow {
  id: string
  name: string
  code: string | null
  type: EmployeeType
  position: string | null
  status: string
  detachmentId: string | null
  detachment: string | null
  email: string | null
  isPlaceholder: boolean
  invite: InviteState
  inviteExpiresAt: string | null
}

export const emailUsable = (email: string | null): boolean => !!email?.trim() && inviteEmailProblem(email.trim()) === null

export function emailText(email: string | null): string {
  if (!email?.trim()) return 'No e-mail'
  return inviteEmailProblem(email.trim()) === 'placeholder_email' ? 'Placeholder e-mail' : email.trim()
}

/** Why an invite cannot do the linking for this record, or null when it can. The invite's database function
 *  (link_profile_via_training_invite) leaves SA and supervisor records for an admin and refuses placeholder rows. */
export function inviteBlock(row: Pick<NoLoginRow, 'type' | 'isPlaceholder'>): string | null {
  if (row.isPlaceholder) return 'Placeholder record, cannot be invited'
  if (needsAdminLink(row.type)) return ADMIN_LINK_NOTE
  return null
}

export const isDisciplineStatus = (status: string): boolean =>
  (INVITE_DISCIPLINE_STATUSES as readonly string[]).includes(status)

export interface InvitePlan {
  /** `expectedEmail` is the address on file this list showed: the server refuses one changed since. */
  send: { employeeId: string; email: string; guardName: string; expectedEmail: string | null }[]
  leftOut: { noEmail: number; alreadyInvited: number; discipline: number; notByInvite: number }
}

type InviteCandidate = Pick<NoLoginRow, 'id' | 'name' | 'type' | 'status' | 'email' | 'isPlaceholder' | 'invite'>

/** Who of the ticked people is e-mailed. Each person left out is counted once, under the first reason that applies. */
export function planNoLoginInvites(
  selected: InviteCandidate[],
  opts: { includeDiscipline: boolean; typedEmail?: { id: string; email: string } },
): InvitePlan {
  const plan: InvitePlan = { send: [], leftOut: { noEmail: 0, alreadyInvited: 0, discipline: 0, notByInvite: 0 } }
  for (const r of selected) {
    const typed = opts.typedEmail?.id === r.id ? opts.typedEmail.email.trim() : ''
    const email = typed || (r.email ?? '').trim()
    if (inviteBlock(r)) plan.leftOut.notByInvite++
    else if (r.invite === 'waiting') plan.leftOut.alreadyInvited++
    else if (!opts.includeDiscipline && isDisciplineStatus(r.status)) plan.leftOut.discipline++
    else if (!emailUsable(email)) plan.leftOut.noEmail++
    else plan.send.push({ employeeId: r.id, email, guardName: r.name, expectedEmail: r.email })
  }
  return plan
}

const LEFT_OUT_REASONS: Record<Exclude<keyof InvitePlan['leftOut'], 'notByInvite'>, string> = {
  alreadyInvited: 'Already invited, so nothing was sent.',
  discipline: 'On a discipline or AWOL status, so nothing was sent.',
  noEmail: 'No usable e-mail, so nothing was sent.',
}

/** Why the list's rules leave this one person out, in the list's words, or null when they are e-mailed. */
export function inviteRefusal(person: InviteCandidate, opts: { includeDiscipline: boolean }): string | null {
  const { send, leftOut } = planNoLoginInvites([person], opts)
  if (send.length) return null
  if (leftOut.notByInvite) return inviteBlock(person)
  if (leftOut.alreadyInvited) return LEFT_OUT_REASONS.alreadyInvited
  return leftOut.discipline ? LEFT_OUT_REASONS.discipline : LEFT_OUT_REASONS.noEmail
}

export const NO_DETACHMENT = 'none'
export const NO_DETACHMENT_LABEL = 'No detachment'

export interface DetachmentSummary {
  /** detachment id, or NO_DETACHMENT: the `det` URL filter's value */
  id: string
  name: string
  noLogin: number
  current: number
}

/** Every detachment with somebody without a login, largest first. */
export function summarizeByDetachment(
  current: { detachmentId: string | null; detachment: string | null; noLogin: boolean }[],
): DetachmentSummary[] {
  const byId = new Map<string, DetachmentSummary>()
  for (const e of current) {
    const id = e.detachmentId ?? NO_DETACHMENT
    const line = byId.get(id)
      ?? { id, name: e.detachmentId ? e.detachment ?? 'Unknown detachment' : NO_DETACHMENT_LABEL, noLogin: 0, current: 0 }
    line.current++
    if (e.noLogin) line.noLogin++
    byId.set(id, line)
  }
  return [...byId.values()]
    .filter((l) => l.noLogin > 0)
    .sort((a, b) => b.noLogin - a.noLogin || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

export interface NoLoginFilters {
  det?: string
  status?: string
  type?: string
  invite?: InviteState
  email?: 'yes' | 'no'
  q?: string
}

/** The URL params the page and its CSV export both read. */
export const NO_LOGIN_FILTER_KEYS = ['det', 'status', 'type', 'invite', 'email', 'q'] as const

export function parseNoLoginFilters(get: (key: string) => string | null | undefined): NoLoginFilters {
  const one = (key: string) => get(key)?.trim() || undefined
  const invite = one('invite')
  const email = one('email')
  return {
    det: one('det'),
    status: one('status'),
    type: one('type'),
    invite: INVITE_STATES.find((s) => s === invite),
    email: email === 'yes' || email === 'no' ? email : undefined,
    q: one('q'),
  }
}

const fold = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

export function filterNoLoginRows(rows: NoLoginRow[], f: NoLoginFilters): NoLoginRow[] {
  const words = f.q ? fold(f.q).split(/\s+/).filter(Boolean) : []
  return rows.filter((r) => {
    if (f.det && (r.detachmentId ?? NO_DETACHMENT) !== f.det) return false
    if (f.status && r.status !== f.status) return false
    if (f.type && r.type !== f.type) return false
    if (f.invite && r.invite !== f.invite) return false
    if (f.email && emailUsable(r.email) !== (f.email === 'yes')) return false
    if (words.length) {
      const hay = fold(`${r.name} ${r.code ?? ''}`)
      if (!words.every((w) => hay.includes(w))) return false
    }
    return true
  })
}

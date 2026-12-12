// Pure chase classification for the Accessibility "By detachment" view and its
// printable / Excel chase pack. One classifier buckets every active roster
// guard once, so the table, the By guard filter, the PDF and the Excel all
// agree. No server imports — unit-tested + safe for any bundle.
import { isOverdue, daysOverdue } from './overdue'
import { groupMaxStamp, type GroupLink } from './group'
import type { OverdueRow } from './loader'

export type ChaseBucket = 'no_account' | 'never' | 'expired'
export type ChaseReason = 'no_login' | 'account_inactive' | null

/** One `profiles.status = 'active'` account. Admins are kept (isAdmin) so a guard whose only live login is an admin one can be exempted. */
export type ChaseAccount = { id: string; isAdmin: boolean; lastAccessibilityAt: string | null }

export type ChaseEmployee = {
  id: string
  fullName: string | null
  guardCode: string | null
  userId: string | null
  linkedUserIds: string[]
  detachmentId: string | null
  detachmentName: string | null
  /** The detachment's payroll batch number (detachments.batch_id -> payroll_batches.batch_number); absent / null = no batch. */
  batchNumber?: string | number | null
}

export type ChaseGuard = {
  employeeId: string
  guardName: string | null
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string | null
  batchNumber?: string | number | null
  bucket: ChaseBucket
  reason: ChaseReason
  /** The guard's ACTIVE account ids (the By guard filter matches Overdue rows on these). */
  accountIds: string[]
  lastConfirmedAt: string | null
  daysOverdue: number | null
}

export type ChaseDetachmentRow = {
  /** Detachment id, or NO_DETACHMENT_KEY. */
  key: string
  detachmentId: string | null
  detachmentName: string
  /** Payroll batch of the detachment; null for "No detachment" and for a detachment with no batch. */
  batchNumber: string | number | null
  noAccount: number
  never: number
  expired: number
  total: number
}

export const NO_DETACHMENT_KEY = 'none'
export const NO_DETACHMENT_LABEL = 'No detachment'

/** The ONE login-ownership rule, for the By detachment table, the By guard list and the nudges: login id -> the roster employee it belongs to.
 *  linked_user_ids is not unique across employees, so a shared login must count for ONE guard. A login in `links` (fetchMultiAccountLinks,
 *  first-wins, every employee status) belongs to the employee that map names while that employee is on this roster; a login outside it
 *  (listed by single-account employees only), or one whose linked employee is not on the roster (resigned, placeholder), goes to the first
 *  roster employee listing it. A login no roster employee lists has no owner (absent from the map). */
export function resolveLoginOwners(emps: ChaseEmployee[], links: Map<string, GroupLink>): Map<string, string> {
  const owners = new Map<string, string>()
  const rosterIds = new Set(emps.map((e) => e.id))
  for (const e of emps) {
    for (const login of new Set([e.userId, ...e.linkedUserIds].filter((u): u is string => !!u))) {
      const link = links.get(login)
      if (link && rosterIds.has(link.employeeId)) owners.set(login, link.employeeId)
      else if (!owners.has(login)) owners.set(login, e.id)
    }
  }
  return owners
}

/** Bucket every roster guard. A guard lands in at most one bucket; admins and up-to-date guards are not returned.
 *  `activeAccounts` holds ONLY active profiles: an account id absent from it is not active.
 *  `links` feeds resolveLoginOwners (the ownership rule the By guard list also groups by). */
export function classifyGuards(
  emps: ChaseEmployee[], activeAccounts: Map<string, ChaseAccount>, nowMs: number, links: Map<string, GroupLink>,
): ChaseGuard[] {
  const out: ChaseGuard[] = []
  const owners = resolveLoginOwners(emps, links)
  for (const e of emps) {
    const base = {
      employeeId: e.id, guardName: e.fullName, guardCode: e.guardCode,
      detachmentId: e.detachmentId, detachmentName: e.detachmentName, batchNumber: e.batchNumber ?? null,
    }
    const allIds = Array.from(new Set([e.userId, ...e.linkedUserIds].filter((u): u is string => !!u)))
      .filter((u) => owners.get(u) === e.id)
    // No login of their own: none listed, or every listed one belongs to another guard.
    if (allIds.length === 0) {
      out.push({ ...base, bucket: 'no_account', reason: 'no_login', accountIds: [], lastConfirmedAt: null, daysOverdue: null })
      continue
    }
    const active = allIds.map((id) => activeAccounts.get(id)).filter((a): a is ChaseAccount => !!a)
    if (active.length === 0) {
      out.push({ ...base, bucket: 'no_account', reason: 'account_inactive', accountIds: [], lastConfirmedAt: null, daysOverdue: null })
      continue
    }
    // Admins are exempt from the middleware accessibility gate, so they can never be chased. Judge the guard on its NON-admin active
    // accounts (as loadOverdueRows does) and exempt it only when none remain: an admin login must not hide a live non-admin sibling.
    const chaseable = active.filter((a) => !a.isAdmin)
    if (chaseable.length === 0) continue
    // Newest stamp over ACTIVE accounts only: a deactivated old login must not hide that the guard cannot confirm today.
    const newest = groupMaxStamp(chaseable.map((a) => ({ last_accessibility_at: a.lastAccessibilityAt })))
    const accountIds = chaseable.map((a) => a.id)
    if (newest === null) {
      out.push({ ...base, bucket: 'never', reason: null, accountIds, lastConfirmedAt: null, daysOverdue: null })
    } else if (isOverdue(newest, nowMs)) {
      out.push({ ...base, bucket: 'expired', reason: null, accountIds, lastConfirmedAt: newest, daysOverdue: daysOverdue(newest, nowMs) })
    }
  }
  return out
}

/** One row per detachment, ranked: total desc, then name asc (case-insensitive), "No detachment" last among equal totals. */
export function summariseByDetachment(guards: ChaseGuard[]): ChaseDetachmentRow[] {
  const byKey = new Map<string, ChaseDetachmentRow>()
  for (const g of guards) {
    const key = g.detachmentId ?? NO_DETACHMENT_KEY
    let row = byKey.get(key)
    if (!row) {
      row = {
        key, detachmentId: g.detachmentId,
        detachmentName: g.detachmentId ? (g.detachmentName ?? 'Unnamed detachment') : NO_DETACHMENT_LABEL,
        batchNumber: g.detachmentId ? (g.batchNumber ?? null) : null,
        noAccount: 0, never: 0, expired: 0, total: 0,
      }
      byKey.set(key, row)
    }
    if (g.bucket === 'no_account') row.noAccount++
    else if (g.bucket === 'never') row.never++
    else row.expired++
    row.total++
  }
  return [...byKey.values()].sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total
    if ((a.key === NO_DETACHMENT_KEY) !== (b.key === NO_DETACHMENT_KEY)) return a.key === NO_DETACHMENT_KEY ? 1 : -1
    return a.detachmentName.toLowerCase().localeCompare(b.detachmentName.toLowerCase())
  })
}

/** The No account wording shared by the pack (PDF / Excel) and the on-screen guard list. */
export function noAccountReasonText(reason: ChaseReason | undefined): string {
  return reason === 'account_inactive' ? 'Account not active' : 'No account yet: help them sign up'
}

/** The "what to say to this guard" line printed in the pack. */
export function chaseReasonText(g: ChaseGuard, formatDate: (iso: string) => string): string {
  if (g.bucket === 'no_account') return noAccountReasonText(g.reason)
  if (g.bucket === 'never') return 'Never submitted'
  if (g.daysOverdue == null || !g.lastConfirmedAt) return 'Expired'
  return `Expired ${g.daysOverdue} days ago, last confirmed ${formatDate(g.lastConfirmedAt)}`
}

/** Overdue-tab rows re-labelled for the chase view: an account row whose accounts belong to no chase guard (a profile not linked to an
 *  active roster guard) becomes `unlinked`, and every no-account chase guard is appended as one `no_account` row (so it can never ALSO
 *  appear as a never/overdue row: it has no active account to be one). */
export function splitOverdueForChase(rows: OverdueRow[], chase: { guards: ChaseGuard[] }): OverdueRow[] {
  // The same ownership decision as classifyGuards: each active login belongs to one chase guard. An account row takes its identity (employee,
  // name, code, detachment) from the guard owning its representative login (else any of its logins), never from loadOverdueRows' own lookup.
  const ownerByAccount = new Map<string, ChaseGuard>()
  for (const g of chase.guards) for (const id of g.accountIds) if (!ownerByAccount.has(id)) ownerByAccount.set(id, g)
  const relabelled = rows.map((r): OverdueRow => {
    const owner = ownerByAccount.get(r.id) ?? r.accountIds.map((id) => ownerByAccount.get(id)).find((g) => !!g)
    if (!owner) return { ...r, status: 'unlinked' }
    // Only the owner's own logins stay on the row (accountIds and accountEmails are index-aligned): a row nudge or a bulk nudge must never
    // reach a login another guard owns.
    const mine = new Set(owner.accountIds)
    const keep = r.accountIds.flatMap((id, i) => (mine.has(id) ? [i] : []))
    const accountIds = keep.map((i) => r.accountIds[i])
    const accountEmails = keep.map((i) => r.accountEmails[i])
    const id = accountIds.includes(r.id) ? r.id : accountIds[0]
    return {
      ...r, id, email: id === r.id ? r.email : accountEmails[0], accountIds, accountEmails,
      employeeId: owner.employeeId, guardName: owner.guardName ?? r.guardName, guardCode: owner.guardCode,
      detachmentId: owner.detachmentId, detachmentName: owner.detachmentName,
    }
  })
  const noAccount = chase.guards
    .filter((g) => g.bucket === 'no_account')
    .map((g): OverdueRow => ({
      id: `emp:${g.employeeId}`,
      email: '',
      accountIds: [],
      accountEmails: [],
      guardName: g.guardName,
      guardCode: g.guardCode,
      detachmentId: g.detachmentId,
      detachmentName: g.detachmentName,
      lastSubmittedAt: null,
      daysOverdue: null,
      lastNudgedAt: null,
      emailFailed: false,
      status: 'no_account',
      lastSeenAt: null,
      lastSignInAt: null,
      lastSignInUnknown: false,
      employeeId: g.employeeId,
      noAccountReason: g.reason,
    }))
  return [...relabelled, ...noAccount]
}

/** Keep only the rows of the given chase guards (a `?detachment=` filter on By guard): account rows match on the guard's active account ids,
 *  no-account rows on the employee id; `unlinked` rows belong to no detachment and are hidden. Built from the SAME chase guards as the table. */
export function filterOverdueRowsToGuards(rows: OverdueRow[], guards: ChaseGuard[]): OverdueRow[] {
  const accountIds = new Set(guards.flatMap((g) => g.accountIds))
  const employeeIds = new Set(guards.map((g) => g.employeeId))
  return rows.filter((r) => {
    if (r.status === 'unlinked') return false
    if (r.status === 'no_account') return r.employeeId != null && employeeIds.has(r.employeeId)
    return r.accountIds.some((id) => accountIds.has(id))
  })
}

'use client'

import { useState, useTransition } from 'react'
import { getUserAuditLog, type UserAuditEntry } from './actions'
import AccountEditHistoryPeek, { type LinkedEmployeeLink } from './AccountEditHistoryPeek'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Friendly labels for the profile-scoped audit actions. Raw action strings
// (e.g. 'user.role.grant') are the source of truth; this is display sugar.
const ACTION_LABELS: Record<string, string> = {
  'user.role.grant': 'Role granted',
  'user.role.revoke': 'Role revoked',
  'user.employee.link': 'Linked to employee',
  'user.employee.unlink': 'Unlinked from employee',
  'user.profile.reset': 'Profile reset',
  'user.account.delete': 'Account deleted',
  'user.login.restored': 'Login turned back on',
  'user.login.restore_skipped': 'Login left off at rehire',
  'user.login.turned_on': 'Login turned back on',
  'user.login.replaced': 'Login turned off (replaced)',
}

// Why the database left a returned guard's login off (the SQLSTATE of the activation guard, 20270127100000).
const SKIP_REASONS: Record<string, string> = {
  EWA01: 'unsafe login: someone else may hold it',
  EWA02: 'the login could not be verified',
}

// A link made by the sign-up trigger itself (#2932): the system actor with source 'signup_email' (the only source the trigger writes). A null
// actor email alone does not mean automatic (other email-less rows keep their display), so all three must hold. 'training_invite' rows come
// from link_profile_via_training_invite, whose actor is the redeemer, so they are never automatic.
function isAutomaticLink(e: UserAuditEntry): boolean {
  return e.action === 'user.employee.link' && e.actorRole === 'system' && e.metadata?.source === 'signup_email'
}

// A one-line summary pulled from the entry's metadata, where it helps.
function summarize(e: UserAuditEntry): string | null {
  const m = e.metadata ?? {}
  if (e.action === 'user.login.restored') return 'the employee came back'
  if (e.action === 'user.login.replaced') return 'a new login replaced it'
  if (e.action === 'user.login.restore_skipped') return SKIP_REASONS[String(m.sqlstate)] ?? 'an error'
  if (e.action === 'user.employee.link' && m.source === 'signup_email') return 'matched by email at sign-up'
  if (e.action === 'user.employee.link' && m.source === 'training_invite') return 'via training invite'
  if (e.action === 'user.role.grant' && Array.isArray(m.added)) return `+ ${(m.added as string[]).join(', ')}`
  if (e.action === 'user.role.revoke' && Array.isArray(m.removed)) return `− ${(m.removed as string[]).join(', ')}`
  if (e.action === 'user.employee.link' && typeof m.guard_code === 'string') return `guard ${m.guard_code}`
  if (e.action === 'user.employee.unlink' && Array.isArray(m.detached_employees)) {
    const codes = (m.detached_employees as Array<{ guard_code?: string | null; full_name?: string | null }>)
      .map((d) => d.guard_code || d.full_name || '?')
      .join(', ')
    return codes ? `from ${codes}` : null
  }
  return null
}

/**
 * Collapsible "who changed what" peek for one account, lazy-loaded from
 * audit_log the first time it's opened. Lives in the Manage Users sheet.
 */
export default function UserAuditPeek({
  userId,
  canViewEditHistory = false,
  linkedEmployees = [],
}: {
  userId: string
  /** The viewer may read the employee edit history: only then do the employee-history links and "Edits made by this account" render. */
  canViewEditHistory?: boolean
  linkedEmployees?: readonly LinkedEmployeeLink[]
}) {
  const [open, setOpen] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [entries, setEntries] = useState<UserAuditEntry[]>([])
  const [pending, startTransition] = useTransition()

  function toggle() {
    const next = !open
    setOpen(next)
    if (next && !loaded) {
      startTransition(async () => {
        const data = await getUserAuditLog(userId)
        setEntries(data)
        setLoaded(true)
      })
    }
  }

  return (
    <>
    <section>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className={cn(TAP_MD, 'flex w-full items-center justify-between text-xs font-semibold text-gray-500 uppercase tracking-wider mb-2 hover:text-gray-700')}
      >
        <span>Activity log</span>
        <span className="text-gray-400">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="space-y-2">
          {pending && !loaded ? (
            <p className="text-xs text-gray-400">Loading…</p>
          ) : entries.length === 0 ? (
            <p className="text-xs text-gray-400">No management activity recorded for this account.</p>
          ) : (
            <ul className="space-y-1.5">
              {entries.map((e) => {
                const s = summarize(e)
                return (
                  <li key={e.id} className="rounded-md border border-gray-100 bg-gray-50 px-3 py-2 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-medium text-gray-800">
                        {ACTION_LABELS[e.action] ?? e.action}
                        {s && <span className="font-normal text-gray-500"> · {s}</span>}
                      </span>
                      <span className="text-gray-400 whitespace-nowrap">{e.fmtTime}</span>
                    </div>
                    {isAutomaticLink(e) ? (
                      <p className="text-[11px] text-gray-500 mt-0.5">automatic</p>
                    ) : (
                      e.actorEmail && <p className="text-[11px] text-gray-500 mt-0.5">by {e.actorEmail}</p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </section>
    {canViewEditHistory && <AccountEditHistoryPeek userId={userId} linkedEmployees={linkedEmployees} />}
    </>
  )
}

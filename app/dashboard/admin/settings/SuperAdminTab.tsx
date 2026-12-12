'use client'

import { useMemo, useState, useTransition } from 'react'
import { startImpersonation, type ImpersonatableUser } from './impersonation-actions'
import { AccountStatusChip } from '@/app/dashboard/admin/users/UsersSection'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const ROLE_FILTER_OPTIONS = ['supervisor', 'sa', 'guard'] as const

export default function SuperAdminTab({
  users, configured,
}: { users: ImpersonatableUser[]; configured: boolean }) {
  const [query, setQuery] = useState('')
  const [roleFilters, setRoleFilters] = useState<Set<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return users.filter((u) => {
      // role filter: show users whose role list intersects with the picked
      // filters (no filters = show everyone).
      if (roleFilters.size > 0 && !u.roles.some((r) => roleFilters.has(r))) {
        return false
      }
      if (!q) return true
      const haystack = `${u.fullName ?? ''} ${u.email} ${u.roles.join(' ')}`.toLowerCase()
      return haystack.includes(q)
    }).slice(0, 50)
  }, [users, query, roleFilters])

  function toggleRole(role: string) {
    const next = new Set(roleFilters)
    if (next.has(role)) next.delete(role)
    else next.add(role)
    setRoleFilters(next)
  }

  function onPick(u: ImpersonatableUser) {
    setError(null)
    setPendingId(u.userId)
    startTransition(async () => {
      const res = await startImpersonation(u.userId)
      // startImpersonation redirects on success; we only see the return value
      // when something blew up before the redirect.
      if (res && !res.ok) {
        setError(res.error ?? 'Failed to start impersonation.')
        setPendingId(null)
      }
    })
  }

  if (!configured) {
    return (
      <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-sm text-red-900 space-y-2">
        <p className="font-semibold">Impersonation isn&apos;t configured.</p>
        <p>
          Set both <code className="bg-red-100 px-1 rounded">SUPABASE_SERVICE_ROLE_KEY</code> and{' '}
          <code className="bg-red-100 px-1 rounded">SUPABASE_JWT_SECRET</code> in
          <code className="bg-red-100 px-1 rounded ml-1">.env.local</code>, then restart{' '}
          <code className="bg-red-100 px-1 rounded">npm run dev</code>.
        </p>
        <p className="text-red-800">
          Get both values from Supabase Dashboard → Project Settings → API + JWT Settings.
          The migration <code className="bg-red-100 px-1 rounded">20260504000000_admin_impersonations</code>{' '}
          must also be applied (<code className="bg-red-100 px-1 rounded">supabase db push</code>).
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-sm text-amber-900">
        <p className="font-semibold">Heads up — this is a session swap, not a preview.</p>
        <p className="mt-1 text-amber-800">
          You&apos;ll be signed in as the chosen user for up to 1 hour. Use the
          banner at the top of the screen (or this tab&apos;s Stop button) to
          revert to your own session. Every start/stop is audit-logged.
        </p>
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">Find a user</label>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Type a name, email, or role…"
          autoFocus
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
        />
      </div>

      <div className="flex flex-wrap gap-2 text-xs">
        <span className="text-gray-500 self-center mr-1">Roles:</span>
        {ROLE_FILTER_OPTIONS.map((role) => {
          const on = roleFilters.has(role)
          return (
            <button
              key={role}
              type="button"
              onClick={() => toggleRole(role)}
              className={cn(TAP_MD, 'rounded-full px-3 py-1 border transition-colors', on
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white text-gray-700 border-gray-300 hover:border-blue-400',
              )}
            >
              {role}
            </button>
          )
        })}
        {roleFilters.size > 0 && (
          <button
            type="button"
            onClick={() => setRoleFilters(new Set())}
            className={cn(TAP_MD, 'text-gray-500 hover:text-gray-800 ml-1')}
          >
            Clear
          </button>
        )}
      </div>

      {error && (
        <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-2">
          {error}
        </div>
      )}

      <div className="bg-white rounded-lg border border-gray-200 overflow-hidden divide-y divide-gray-100">
        {filtered.length === 0 ? (
          <div className="px-4 py-6 text-center text-sm text-gray-500">No users match.</div>
        ) : (
          filtered.map((u) => {
            const display = u.fullName ?? u.email
            const sub = u.fullName ? u.email : null
            const isThisPending = pendingId === u.userId && isPending
            return (
              <button
                key={u.userId}
                type="button"
                onClick={() => onPick(u)}
                disabled={isPending}
                className={cn(TAP_MD, 'w-full flex items-center justify-between px-4 py-2.5 hover:bg-gray-50 disabled:opacity-50 text-left')}
              >
                <div className="min-w-0">
                  <div className="text-sm font-medium text-gray-900 truncate">{display}</div>
                  {sub && <div className="text-xs text-gray-500 truncate">{sub}</div>}
                  <div className="mt-0.5 flex flex-wrap items-center gap-1">
                    {u.status !== 'active' && <AccountStatusChip status={u.status} />}
                    {u.roles.map((r) => (
                      <span key={r} className="text-[10px] uppercase tracking-wide bg-gray-100 text-gray-700 rounded px-1.5 py-0.5">
                        {r}
                      </span>
                    ))}
                  </div>
                </div>
                <span className="text-xs text-blue-600 font-semibold whitespace-nowrap ml-3">
                  {isThisPending ? 'Switching…' : 'View as user →'}
                </span>
              </button>
            )
          })
        )}
      </div>
      {users.length > filtered.length && filtered.length === 50 && (
        <p className="text-xs text-gray-500">Showing first 50 matches. Refine your search.</p>
      )}
    </div>
  )
}

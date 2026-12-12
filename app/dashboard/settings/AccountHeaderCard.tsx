// app/dashboard/settings/AccountHeaderCard.tsx
//
// Who am I signed in as: name, email, every role and how I sign in. Read-only
// and server-renderable. The sign-in line is dropped when the method is unknown.
import RoleBadge from '@/components/master-lists/RoleBadge'
import type { UserRole } from '@/types/auth'

export default function AccountHeaderCard({
  name,
  email,
  roles,
  signInMethod,
}: {
  name: string
  email: string | null
  roles: UserRole[]
  signInMethod: string | null
}) {
  return (
    <section aria-label="Your account" className="mb-5 rounded-lg border border-slate-200 bg-white px-4 py-3">
      <p className="truncate text-base font-semibold text-slate-900">{name}</p>
      {email && <p className="truncate text-sm text-slate-500">{email}</p>}
      {roles.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {roles.map((r) => <RoleBadge key={r} role={r} />)}
        </div>
      )}
      {signInMethod && (
        <p className="mt-2 text-xs text-slate-500">
          Signs in with <span className="font-medium text-slate-700">{signInMethod}</span>
        </p>
      )}
    </section>
  )
}

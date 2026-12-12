// Type-only import (erased at build), so the server-only audit-log module never reaches this bundle.
import type { ActorRole } from '@/lib/audit-log'

const ROLE_PILL_CLS: Record<ActorRole, string> = {
  super_admin: 'bg-purple-100 text-purple-800 ring-purple-200',
  department_manager: 'bg-orange-100 text-orange-800 ring-orange-200',
  admin:       'bg-red-100 text-red-800 ring-red-200',
  supervisor:  'bg-blue-100 text-blue-800 ring-blue-200',
  sa:          'bg-green-100 text-green-800 ring-green-200',
  guard:       'bg-slate-100 text-slate-800 ring-slate-200',
  system:      'bg-gray-100 text-gray-700 ring-gray-200',
  anonymous:   'bg-amber-100 text-amber-800 ring-amber-200',
}

const ROLE_LABEL: Record<ActorRole, string> = {
  super_admin: 'Super',
  department_manager: 'Dept. Mgr.',
  admin:       'Admin',
  supervisor:  'Supervisor',
  sa:          'SA',
  guard:       'Guard',
  system:      'System',
  anonymous:   'Anonymous',
}

// The pill and the Actor filter dropdown share one label set, so a role reads the same in both places.
export function actorRoleLabel(role: string | null | undefined): string {
  const r = (role ?? 'system') as ActorRole
  return ROLE_LABEL[r] ?? r
}

export default function ActorPill({ role }: { role: string | null | undefined }) {
  const r = (role ?? 'system') as ActorRole
  const cls = ROLE_PILL_CLS[r] ?? ROLE_PILL_CLS.system
  const label = actorRoleLabel(role)
  return (
    <span className={`inline-flex items-center text-[10px] font-bold uppercase tracking-wider px-2 py-[1px] rounded-full ring-1 ${cls}`}>
      {label}
    </span>
  )
}

import { getRoleLabel, getRoleColor } from '@/lib/roles'
import type { UserRole } from '@/types/auth'

export default function RoleBadge({ role }: { role: UserRole }) {
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${getRoleColor(role)}`}
    >
      {getRoleLabel(role)}
    </span>
  )
}

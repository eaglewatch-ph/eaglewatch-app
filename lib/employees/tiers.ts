// Pure 4-tier model for the employee masterlist. Composes the canonical
// status sets from lib/employee-statuses.ts into the display tiers the shell
// renders (flat tier chips + opt-in grouped sections). No React/Supabase.
import type { StatusTone } from '@/components/admin/queue-page/tokens'
import {
  EMPLOYEE_IN_PROCESS_STATUSES,
  EMPLOYEE_II_ACTIVE_STATUSES,
  EMPLOYEE_III_TEMP_INACTIVE_STATUSES,
  EMPLOYEE_INACTIVE_STATUSES,
} from '@/lib/employee-statuses'

export type EmployeeTierId = 'in_process' | 'active' | 'temp_inactive' | 'perm_inactive'

export type EmployeeTier = {
  id: EmployeeTierId
  label: string
  tone: StatusTone
  statuses: readonly string[]
  terminal?: boolean
}

export const EMPLOYEE_TIERS: EmployeeTier[] = [
  { id: 'in_process',   label: 'In Process',            tone: 'info',         statuses: EMPLOYEE_IN_PROCESS_STATUSES },
  { id: 'active',       label: 'Active',                tone: 'acknowledged', statuses: EMPLOYEE_II_ACTIVE_STATUSES },
  { id: 'temp_inactive', label: 'Temporarily Inactive', tone: 'pending',      statuses: EMPLOYEE_III_TEMP_INACTIVE_STATUSES },
  { id: 'perm_inactive', label: 'Permanently Inactive', tone: 'cancelled',    statuses: EMPLOYEE_INACTIVE_STATUSES, terminal: true },
]

const STATUS_TO_TIER: Record<string, EmployeeTierId> = (() => {
  const m: Record<string, EmployeeTierId> = {}
  for (const t of EMPLOYEE_TIERS) for (const s of t.statuses) m[s] = t.id
  return m
})()

export function tierForStatus(status: string): EmployeeTierId | null {
  return STATUS_TO_TIER[status] ?? null
}

export function statusesForTier(tier: EmployeeTierId): readonly string[] {
  return EMPLOYEE_TIERS.find((t) => t.id === tier)?.statuses ?? []
}

export function aggregateTierCounts(
  perStatus: { status: string; total: number }[],
): Record<EmployeeTierId, number> {
  const out: Record<EmployeeTierId, number> = { in_process: 0, active: 0, temp_inactive: 0, perm_inactive: 0 }
  for (const r of perStatus) {
    const tier = tierForStatus(r.status)
    if (tier) out[tier] += r.total
  }
  return out
}

import type { SearchableOption } from '@/components/SearchableSelect'
import { EMPLOYEE_TIERS, tierForStatus } from '@/lib/employees/tiers'
import { employeeStatusText } from '@/lib/employees'

function labelFor(status: string): string {
  return employeeStatusText(status)
}

export function buildStatusFilterOptions(statuses: string[]): SearchableOption[] {
  const present = new Set(statuses)
  const seen = new Set<string>()
  const out: SearchableOption[] = []

  // Grouped, in tier order, preserving each tier's internal status order.
  for (const tier of EMPLOYEE_TIERS) {
    for (const s of tier.statuses) {
      if (!present.has(s) || seen.has(s)) continue
      seen.add(s)
      out.push({ value: s, label: labelFor(s), group: tier.label })
    }
  }

  // Any status not mapped to a tier — append ungrouped so nothing is dropped.
  for (const s of statuses) {
    if (seen.has(s) || tierForStatus(s) != null) continue
    seen.add(s)
    out.push({ value: s, label: labelFor(s) })
  }

  return out
}

// lib/dashboard/actions/guards-multiple-logins.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { linkedAccountIds, groupMultiLoginEmployees, type EmployeeLinks } from '@/lib/account-links/multi-login'
import type { CardData } from '@/lib/dashboard/types'

const VIEW_ALL = '/dashboard/admin/users?tab=active#multiple-logins'

export async function getGuardsMultipleLoginsData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()

  // Only user-linked employees (~200 of 10K+), per the Users-page pattern.
  const { data: empData } = await supabase
    .from('employees')
    .select('id, user_id, linked_user_ids, guard_code, full_name')
    .or('user_id.not.is.null,linked_user_ids.neq.{}')
  const employees = (empData ?? []) as EmployeeLinks[]

  // Resolve which candidate ids are real profiles (chunked to avoid URL
  // truncation per CLAUDE.md). Map id -> name/email for the item rows.
  const candidateIds = Array.from(new Set(
    employees.flatMap((e) => {
      const { primary, aliases } = linkedAccountIds(e)
      return [primary, ...aliases].filter((x): x is string => !!x)
    }),
  ))
  const profileRows = await selectInChunks<{ id: string; email: string | null; full_name: string | null }>(
    candidateIds,
    (chunk) => supabase.from('profiles').select('id, email, full_name').in('id', chunk),
  )
  const profileById = new Map(profileRows.map((p) => [p.id, p]))

  const groups = groupMultiLoginEmployees(employees, (uid) => {
    const p = profileById.get(uid)
    if (!p) return null
    return { email: p.email, fullName: p.full_name, lastActivity: null, lastSeen: null }
  })

  const items = groups.slice(0, 3).map((g) => ({
    id: g.employeeId,
    name: g.fullName ?? '(no name)',
    subText: g.guardCode ? `#${g.guardCode}` : undefined,
    rightLabel: `${g.accounts.length} logins`,
    href: VIEW_ALL,
  }))

  return {
    heroNum: groups.length,
    severity: 'ok', // informational — never an alert color
    items,
    asOfMs: Date.now(),
    viewAllHref: VIEW_ALL,
    emptyMessage: 'No accounts with multiple logins.',
  }
}

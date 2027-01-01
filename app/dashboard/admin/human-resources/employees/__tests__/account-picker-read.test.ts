// The "Link existing account" picker reads must page past PostgREST's 1,000-row cap. A read that stops after the first page drops
// every account beyond it and stops excluding logins already linked to another employee (they would be offered again).
import { describe, it, expect, vi } from 'vitest'
import { readAccountPicker, availableAccounts } from '@/app/dashboard/admin/human-resources/employees/account-picker-read'

const h = vi.hoisted(() => ({ admin: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))

// A range-honouring fake: each table is a fixed row list, served by the .range(from, to) window fetchAllRows asks for.
function reader(tables: Record<string, unknown[]>) {
  return {
    from: (table: string) => ({
      select: () => {
        const q: Record<string, unknown> = {}
        q.or = () => q
        q.order = () => q
        q.range = async (from: number, to: number) => ({ data: tables[table].slice(from, to + 1), error: null, status: 200 })
        return q
      },
    }),
  }
}

describe('readAccountPicker paging', () => {
  it('offers a profile past the first 1,000 and excludes an alias linked on a later page of employees', async () => {
    const profiles = Array.from({ length: 1000 }, (_, i) => ({ id: `p-${i}`, email: `p${i}@example.test`, full_name: null }))
    profiles.push({ id: 'p-late', email: 'late@example.test', full_name: null }, { id: 'p-late-linked', email: 'linked@example.test', full_name: null })
    const employees = Array.from({ length: 1000 }, (_, i) => ({ user_id: `other-${i}`, linked_user_ids: [] as string[] }))
    employees.push({ user_id: null as unknown as string, linked_user_ids: ['p-late-linked'] })

    // Each fake serves one table only: the accounts read with the form's client, or the employee rows read with the server's, fails the list.
    h.admin = reader({ profiles })
    const res = await readAccountPicker(reader({ employees }))
    expect(res.failed).toBe(false)
    expect(res.profiles).toHaveLength(1002)
    expect(res.linkedRows).toHaveLength(1001)

    const ids = availableAccounts(res.profiles, res.linkedRows).map((p) => p.id)
    expect(ids).toContain('p-late')
    expect(ids).not.toContain('p-late-linked')
  })
})

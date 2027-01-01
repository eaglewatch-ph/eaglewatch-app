import { describe, it, expect } from 'vitest'
import { resolveUserNames } from './resolve-user-names'

// Minimal chainable PostgREST stub. Branches on which table `.from()` was
// called with and which `.in()` ids were passed to return canned rows.
// This mirrors the pattern in lib/movements/links.test.ts.
function stubClient(opts: {
  employees?: Array<{ user_id: string; full_name: string | null }>
  profiles?: Array<{ id: string; first_name: string | null; last_name: string | null; full_name?: string | null }>
}) {
  let currentTable = ''
  let columns: string[] = []
  const builder: any = {
    _inVals: [] as string[],
    from(table: string) { currentTable = table; return builder },
    // Like PostgREST, a row answers only the columns that were selected.
    select(list: string) { columns = list.split(',').map((c) => c.trim()); return builder },
    in(_col: string, vals: string[]) { builder._inVals = vals; return builder },
    then(resolve: any) {
      const ids = new Set(builder._inVals)
      let rows: any[] = []
      if (currentTable === 'employees') {
        rows = (opts.employees ?? []).filter((e) => ids.has(e.user_id))
      } else if (currentTable === 'profiles') {
        rows = (opts.profiles ?? []).filter((p) => ids.has(p.id))
      }
      const data = rows.map((row) => Object.fromEntries(columns.map((c) => [c, row[c]])))
      return Promise.resolve({ data }).then(resolve)
    },
  }
  return builder
}

describe('resolveUserNames', () => {
  it('resolves a name from employees', async () => {
    const supabase = stubClient({
      employees: [{ user_id: 'u1', full_name: 'Juan Dela Cruz' }],
    })
    const map = await resolveUserNames(supabase, ['u1'])
    expect(map.get('u1')).toBe('Juan Dela Cruz')
    expect(map.size).toBe(1)
  })

  it('falls back to profiles composed name when employee has no full_name', async () => {
    const supabase = stubClient({
      employees: [{ user_id: 'u1', full_name: null }],
      profiles: [{ id: 'u1', first_name: 'Maria', last_name: 'Santos' }],
    })
    const map = await resolveUserNames(supabase, ['u1'])
    expect(map.get('u1')).toBe('Maria Santos')
  })

  // Catches: an account with no name parts showing as "(unnamed)" although it has a full_name.
  it('falls back to the profile full_name when first_name and last_name are blank', async () => {
    const supabase = stubClient({
      employees: [],
      profiles: [{ id: 'u2', first_name: null, last_name: null, full_name: 'Test Guard Two' }],
    })
    const map = await resolveUserNames(supabase, ['u2'])
    expect(map.get('u2')).toBe('Test Guard Two')
  })

  it('returns empty map for empty input', async () => {
    const supabase = stubClient({})
    const map = await resolveUserNames(supabase, [])
    expect(map.size).toBe(0)
  })

  it('dedupes ids and skips blank entries', async () => {
    const supabase = stubClient({
      employees: [{ user_id: 'u1', full_name: 'Pedro Reyes' }],
    })
    // 'u1' duplicated, '' and undefined-like blank included
    const map = await resolveUserNames(supabase, ['u1', 'u1', '', 'u1'])
    expect(map.get('u1')).toBe('Pedro Reyes')
    expect(map.size).toBe(1)
  })
})

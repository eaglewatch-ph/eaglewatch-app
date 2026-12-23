import { describe, it, expect, vi } from 'vitest'
import { toCachedDetachment, toCachedEmployee, fetchEmployeesForCache } from '@/lib/offline/seed-readers'

// Answers with only the columns the query selected, as the API does.
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => ({
      select: (columns: string) => ({
        in: () => ({
          not: async () => ({
            data: [Object.fromEntries(Object.entries({ id: 'e9', full_name: 'Holder, Provisional', is_placeholder: true }).filter(([k]) => columns.split(', ').includes(k)))],
          }),
        }),
      }),
    }),
  }),
}))

describe('toCachedDetachment', () => {
  it('maps a row and lowercases name into name_lc', () => {
    const out = toCachedDetachment({
      id: 'd1', name: 'Store 149 EDSA', city: 'Quezon City', area: 'NCR',
      status: 'operational', client_id: 'c1', clients: { name: 'SM Supermalls' },
      latitude: 14.6566, longitude: 121.0301,
    })
    expect(out).toEqual({
      id: 'd1', name: 'Store 149 EDSA', name_lc: 'store 149 edsa',
      city: 'Quezon City', area: 'NCR', status: 'operational',
      client_id: 'c1', client_name: 'SM Supermalls',
      latitude: 14.6566, longitude: 121.0301,
    })
  })

  it('null-coalesces missing optional fields', () => {
    const out = toCachedDetachment({ id: 'd2', name: 'X' })
    expect(out.city).toBeNull()
    expect(out.area).toBeNull()
    expect(out.status).toBeNull()
    expect(out.client_id).toBeNull()
    expect(out.client_name).toBeNull()
    expect(out.name_lc).toBe('x')
    // Coordinates must land as null, never undefined-by-omission — the offline
    // GPS check reads a missing pair as "can't tell" and stays silent.
    expect(out.latitude).toBeNull()
    expect(out.longitude).toBeNull()
  })

  it('rejects non-numeric coordinates rather than passing junk to the distance check', () => {
    const out = toCachedDetachment({ id: 'd3', name: 'Y', latitude: '14.65', longitude: null })
    expect(out.latitude).toBeNull()
    expect(out.longitude).toBeNull()
  })
})

describe('toCachedEmployee', () => {
  it('maps a row, lowercases name, pulls detachment_name from the embed', () => {
    const out = toCachedEmployee({
      id: 'e1', full_name: 'Digu, Zufono C.', position: 'SG', guard_code: 'G-100',
      status: 'on_duty', photo_url: 'http://x/p.png', detachment_id: 'd1',
      employee_type: 'guard', previous_guard_codes: ['OLD-1'],
      detachments: { name: 'Store 149 EDSA' },
    })
    expect(out).toEqual({
      id: 'e1', full_name: 'Digu, Zufono C.', name_lc: 'digu, zufono c.',
      position: 'SG', guard_code: 'G-100', status: 'on_duty', photo_url: 'http://x/p.png',
      detachment_id: 'd1', detachment_name: 'Store 149 EDSA',
      employee_type: 'guard', previous_guard_codes: ['OLD-1'], is_placeholder: false,
    })
  })

  it('null-coalesces missing optional fields', () => {
    const out = toCachedEmployee({ id: 'e2', full_name: 'A B' })
    expect(out.position).toBeNull()
    expect(out.guard_code).toBeNull()
    expect(out.detachment_id).toBeNull()
    expect(out.detachment_name).toBeNull()
    expect(out.employee_type).toBeNull()
    expect(out.previous_guard_codes).toBeNull()
    expect(out.name_lc).toBe('a b')
  })
})

describe('fetchEmployeesForCache', () => {
  // Failure caught: the saved roster does not carry the flag, so offline pickers offer provisional placeholders.
  it('saves the placeholder flag with each row', async () => {
    expect((await fetchEmployeesForCache(['d1']))[0].is_placeholder).toBe(true)
  })
})

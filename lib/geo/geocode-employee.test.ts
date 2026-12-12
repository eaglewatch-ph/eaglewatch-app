import { describe, it, expect, vi, beforeEach } from 'vitest'

// geocodeEmployees awaits a lookup and then writes the pin. If the address changed while the lookup was in flight (the
// address decision NULLs the pin when street/barangay/city change), the write must match zero rows instead of restoring
// the old pin. The fake table applies the UPDATE's filters to its one row, like Postgres would.
const mocks = vi.hoisted(() => ({ geocodeQuery: vi.fn() }))
vi.mock('@/lib/detachments/geocode', () => ({ geocodeQuery: mocks.geocodeQuery }))

import { geocodeEmployees, geocodeEmployeeIfUnchanged } from './geocode-employee'

type Row = Record<string, unknown>
function fakeClient(row: Row) {
  return {
    from: () => ({
      update: (patch: Row) => {
        const filters: Array<[string, unknown]> = []
        let returning = false
        const q: any = {
          select: () => { returning = true; return q },
          eq: (c: string, v: unknown) => { filters.push([c, v]); return q },
          is: (c: string, v: unknown) => { filters.push([c, v]); return q },
          then: (resolve: (r: { data: Row[] | null; error: null }) => unknown) => {
            const matched = filters.every(([c, v]) => (v === null ? row[c] == null : row[c] === v))
            if (matched) Object.assign(row, patch)
            return resolve({ data: returning ? (matched ? [{ id: row.id }] : []) : null, error: null })
          },
        }
        return q
      },
    }),
  }
}

const geocoded = { id: 'e1', street: '1 Sample St', barangay: 'Brgy Test', city: null as string | null }

beforeEach(() => {
  mocks.geocodeQuery.mockReset()
  mocks.geocodeQuery.mockResolvedValue({ precision: 'rooftop', lat: 14.5, lng: 121 })
})

describe('geocodeEmployees write', () => {
  it('writes the pin while the geocoded address is still the saved one (null city matches NULL)', async () => {
    const row: Row = { id: 'e1', street: '1 Sample St', barangay: 'Brgy Test', city: null, latitude: null }
    const res = await geocodeEmployees(fakeClient(row), [geocoded], 5)
    expect(res.geocoded).toBe(1)
    expect(row.latitude).toBe(14.5)
  })

  it('does not restore the old pin when the address changed during the lookup', async () => {
    // The decision cleared the pin and saved a new street while the lookup for the old one was in flight.
    const row: Row = { id: 'e1', street: '9 New St', barangay: 'Brgy Test', city: null, latitude: null, geocode_precision: null }
    const res = await geocodeEmployees(fakeClient(row), [geocoded], 5)
    expect(row.latitude).toBeNull()
    expect(row.geocode_precision).toBeNull()
    // The pin was not stored, so it must not be reported as geocoded (the Travel Grades toast reads this count).
    expect(res.geocoded).toBe(0)
    expect(res.failed).toBe(1)
  })
})

describe('geocodeEmployeeIfUnchanged write', () => {
  const saved = { id: 'e1', street: '1 Sample St', barangay: 'Brgy Test', city: null as string | null, province: null as string | null }

  it('returns false and leaves the pin alone when the stored address no longer matches (zero rows written)', async () => {
    const row: Row = { id: 'e1', street: '9 New St', barangay: 'Brgy Test', city: null, province: null, latitude: null }
    expect(await geocodeEmployeeIfUnchanged(fakeClient(row), saved)).toBe(false)
    expect(row.latitude).toBeNull()
  })
})

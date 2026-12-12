import { describe, it, expect } from 'vitest'
import { fetchAssignableEmployees, SUPPORT_JOB_TITLES } from '@/lib/detachments/assignable-employees'
import { employeeTypeFromPosition } from '@/lib/employees'

type Row = { id: string; full_name: string | null; employee_type?: string; position?: string | null }

/** Minimal PostgREST-shaped stub: records the filter each chained call used. */
function stubClient(byType: Row[], byTitle: Row[]) {
  const calls: { column: string; values: string[] }[] = []
  return {
    calls,
    from() {
      return {
        select() {
          return {
            in(column: string, values: string[]) {
              calls.push({ column, values })
              return {
                order: () => Promise.resolve({
                  data: column === 'employee_type' ? byType : byTitle,
                }),
              }
            },
          }
        },
      }
    },
  }
}

describe('support roles are guards', () => {
  it.each([...SUPPORT_JOB_TITLES])('%s maps to employee_type "guard"', (title) => {
    expect(employeeTypeFromPosition(title)).toBe('guard')
  })

  it('supervisory titles still map to supervisor', () => {
    expect(employeeTypeFromPosition('Detachment Commander')).toBe('supervisor')
    expect(employeeTypeFromPosition('Supervisor')).toBe('supervisor')
  })

  it('Security Assistant still maps to sa', () => {
    expect(employeeTypeFromPosition('Security Assistant')).toBe('sa')
  })
})

describe('fetchAssignableEmployees', () => {
  it('returns supervisors/SAs AND guard-typed support roles', async () => {
    const client = stubClient(
      [{ id: 'a', full_name: 'Alvarez, Ana', employee_type: 'supervisor' }],
      [{ id: 'z', full_name: 'Zelvano, Zoe', employee_type: 'guard', position: 'CCTV' }],
    )
    const rows = await fetchAssignableEmployees<Row>(client)
    expect(rows.map((r) => r.id)).toEqual(['a', 'z'])
  })

  it('sorts the merged result by name, not by which query produced it', async () => {
    const client = stubClient(
      [{ id: 'm', full_name: 'Medina, Mia' }],
      [{ id: 'b', full_name: 'Bautista, Ben' }],
    )
    const rows = await fetchAssignableEmployees<Row>(client)
    expect(rows.map((r) => r.full_name)).toEqual(['Bautista, Ben', 'Medina, Mia'])
  })

  it('de-duplicates someone matched by both filters', async () => {
    const dup = { id: 'same', full_name: 'Dela Cruz, Dan' }
    const client = stubClient([dup], [dup])
    const rows = await fetchAssignableEmployees<Row>(client)
    expect(rows).toHaveLength(1)
  })

  it('filters by JOB TITLE, never by a blanket employee_type=guard', async () => {
    // Widening to all guards would blow past PostgREST's 1000-row cap and
    // silently truncate the picker — the exact bug the original filter existed
    // to prevent. Assert the queries stay narrow.
    const client = stubClient([], [])
    await fetchAssignableEmployees<Row>(client)

    const typeCall = client.calls.find((c) => c.column === 'employee_type')
    expect(typeCall?.values).toEqual(['supervisor', 'sa'])
    expect(typeCall?.values).not.toContain('guard')

    const titleCall = client.calls.find((c) => c.column === 'position')
    expect(titleCall?.values).toEqual([...SUPPORT_JOB_TITLES])
  })

  it('tolerates either side returning nothing', async () => {
    const client = stubClient([{ id: 'a', full_name: 'Only, One' }], [])
    expect(await fetchAssignableEmployees<Row>(client)).toHaveLength(1)
  })
})

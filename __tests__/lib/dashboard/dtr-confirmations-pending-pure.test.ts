import { describe, it, expect } from 'vitest'
import {
  buildPendingSites,
  filterPendingSites,
  sortPendingSites,
  pickCardItems,
  type AssignmentRow,
  type PendingSiteCount,
  type PendingSite,
} from '@/lib/dashboard/dtr-confirmations-pending-pure'
import { ON_SITE_COMMAND_POSITIONS } from '@/lib/allowance/types'

const count = (
  detachment_id: string,
  name: string | null,
  cells = 1,
  extra: Partial<PendingSiteCount> = {},
): PendingSiteCount => ({
  detachment_id,
  detachment_name: name,
  client_name: null,
  area: null,
  pending_cells: cells,
  oldest_work_date: '2026-08-01',
  ...extra,
})
const sup = (detachment_id: string, position: string, full_name: string): AssignmentRow => ({
  detachment_id,
  position,
  employees: { full_name },
})

describe('buildPendingSites — pre-counted rows in, one PendingSite per detachment out', () => {
  it('maps counts through with names and cell totals', () => {
    const out = buildPendingSites([count('d1', 'Alpha', 2), count('d2', 'Bravo', 1)], [])
    expect(out.map((s) => [s.name, s.pendingCells])).toEqual([['Alpha', 2], ['Bravo', 1]])
  })

  it('passes client, area, and oldest date through', () => {
    const out = buildPendingSites(
      [count('d1', 'Alpha', 3, { client_name: 'McDonald’s', area: 'NCR', oldest_work_date: '2026-07-20' })],
      [],
    )
    expect(out[0]).toMatchObject({
      clientName: 'McDonald’s',
      area: 'NCR',
      oldestWorkDate: '2026-07-20',
    })
  })

  it('keeps sites with NO assignment at all (the old blind spot)', () => {
    const out = buildPendingSites([count('d9', 'Unstaffed Site')], [])
    expect(out).toHaveLength(1)
    expect(out[0].accountable).toBeNull()
    expect(out[0].accountablePosition).toBeNull()
  })

  it('returns nothing when there are no pending counts, even with supervisors', () => {
    const out = buildPendingSites([], [sup('d1', 'Detachment Commander', 'Someone')])
    expect(out).toEqual([])
  })

  it('coerces a bigint-serialized cell count to number', () => {
    // PostgREST serializes bigint as a JSON number, but belt-and-braces
    // against a string slipping through the (supabase as any) cast.
    const out = buildPendingSites(
      [count('d1', 'Alpha', '4' as unknown as number)],
      [],
    )
    expect(out[0].pendingCells).toBe(4)
  })
})

describe('buildPendingSites — accountable party (unchanged precedence)', () => {
  it('picks the highest-ranking supervisor at the site', () => {
    const out = buildPendingSites(
      [count('d1', 'Alpha')],
      [
        sup('d1', 'Supervisor Reliever', 'Reliever, Rey'),
        sup('d1', 'Detachment Commander', 'Commander, Cora'),
        sup('d1', 'Supervisor', 'Super, Sam'),
      ],
    )
    expect(out[0].accountable).toBe('Commander, Cora')
    expect(out[0].accountablePosition).toBe('Detachment Commander')
  })

  it('names the assigned Security Assistant when no on-site command exists', () => {
    const out = buildPendingSites(
      [count('d1', 'McDonald’s Kamias')],
      [sup('d1', 'Security Assistant', 'Assist, Anna')],
    )
    expect(out[0].accountable).toBe('Assist, Anna')
    expect(out[0].accountablePosition).toBe('Security Assistant')
  })

  it('never lets the SA fallback shadow an on-site supervisor', () => {
    const out = buildPendingSites(
      [count('d1', 'Alpha')],
      [sup('d1', 'Security Assistant', 'Assist, Anna'), sup('d1', 'Supervisor', 'Super, Sam')],
    )
    expect(out[0].accountable).toBe('Super, Sam')
  })

  it('ignores supervisor rows with no employee name', () => {
    const out = buildPendingSites(
      [count('d1', 'Alpha')],
      [{ detachment_id: 'd1', position: 'Detachment Commander', employees: { full_name: null } }],
    )
    expect(out[0].accountable).toBeNull()
  })

  it('does not leak a supervisor from another detachment', () => {
    const out = buildPendingSites(
      [count('d1', 'Alpha')],
      [sup('d2', 'Detachment Commander', 'Elsewhere, Ed')],
    )
    expect(out[0].accountable).toBeNull()
  })

  it('never names a support role — they are absent from the shared command list', () => {
    expect([...ON_SITE_COMMAND_POSITIONS]).not.toContain('Safety Marshal')
    expect([...ON_SITE_COMMAND_POSITIONS]).not.toContain('CCTV')
    expect([...ON_SITE_COMMAND_POSITIONS]).toContain('Supervisor')
    const out = buildPendingSites(
      [count('d1', 'Alpha')],
      [sup('d1', 'Safety Marshal', 'Marshal, Mia')],
    )
    expect(out[0].accountable).toBeNull()
  })
})

describe('buildPendingSites — ordering', () => {
  it('sorts worst backlog first', () => {
    const out = buildPendingSites([count('d1', 'Alpha', 1), count('d2', 'Bravo', 3)], [])
    expect(out.map((s) => s.name)).toEqual(['Bravo', 'Alpha'])
  })

  it('breaks ties by name so equal sites do not reshuffle between renders', () => {
    const out = buildPendingSites([count('d2', 'Zulu'), count('d1', 'Alpha')], [])
    expect(out.map((s) => s.name)).toEqual(['Alpha', 'Zulu'])
  })

  it('falls back to an em-dash when the detachment name is missing', () => {
    const out = buildPendingSites([count('d1', null)], [])
    expect(out[0].name).toBe('—')
  })
})

const site = (
  name: string,
  pendingCells: number,
  accountable: string | null,
  extra: Partial<PendingSite> = {},
): PendingSite => ({
  detachmentId: name.toLowerCase(),
  name,
  clientName: null,
  area: null,
  pendingCells,
  oldestWorkDate: '2026-08-01',
  accountable,
  accountablePosition: accountable ? 'Security Assistant' : null,
  ...extra,
})

describe('filterPendingSites', () => {
  const sites = [
    site('McDo Kamias', 10, 'Assist, Anna', { clientName: 'McDonald’s', area: 'NCR' }),
    site('PS Trinoma', 5, 'Cy, Carla', { clientName: 'Planet Sports', area: 'NCR' }),
    site('Cebu Depot', 3, null, { clientName: 'Omega', area: 'Visayas' }),
  ]

  it('passes everything through with no filters', () => {
    expect(filterPendingSites(sites, {})).toHaveLength(3)
  })

  it('matches q against site name, client, and accountable (case-insensitive)', () => {
    expect(filterPendingSites(sites, { q: 'kamias' }).map((s) => s.name)).toEqual(['McDo Kamias'])
    expect(filterPendingSites(sites, { q: 'planet' }).map((s) => s.name)).toEqual(['PS Trinoma'])
    expect(filterPendingSites(sites, { q: 'anna' }).map((s) => s.name)).toEqual(['McDo Kamias'])
  })

  it('filters by exact client and area, and composes with q', () => {
    expect(filterPendingSites(sites, { client: 'Omega' }).map((s) => s.name)).toEqual(['Cebu Depot'])
    expect(filterPendingSites(sites, { area: 'NCR' })).toHaveLength(2)
    expect(filterPendingSites(sites, { area: 'NCR', q: 'trinoma' }).map((s) => s.name)).toEqual(['PS Trinoma'])
  })
})

describe('sortPendingSites', () => {
  const sites = [
    site('Bravo', 5, 'Zed, Zoe', { area: 'NCR', oldestWorkDate: '2026-08-05' }),
    site('Alpha', 10, null, { area: 'Visayas', oldestWorkDate: '2026-07-20' }),
    site('Charlie', 5, 'Ann, Amy', { area: null, oldestWorkDate: '2026-08-01' }),
  ]

  it('returns input untouched for null sort (default ranking preserved)', () => {
    expect(sortPendingSites(sites, null)).toBe(sites)
  })

  it('sorts by cells with name tiebreak', () => {
    const out = sortPendingSites(sites, { key: 'cells', dir: 'desc' })
    expect(out.map((s) => s.name)).toEqual(['Alpha', 'Bravo', 'Charlie'])
  })

  it('sorts by oldest date ascending', () => {
    const out = sortPendingSites(sites, { key: 'oldest', dir: 'asc' })
    expect(out.map((s) => s.name)).toEqual(['Alpha', 'Charlie', 'Bravo'])
  })

  it('sorts text keys with nulls last in BOTH directions', () => {
    const asc = sortPendingSites(sites, { key: 'accountable', dir: 'asc' })
    expect(asc.map((s) => s.accountable)).toEqual(['Ann, Amy', 'Zed, Zoe', null])
    const desc = sortPendingSites(sites, { key: 'accountable', dir: 'desc' })
    expect(desc.map((s) => s.accountable)).toEqual(['Zed, Zoe', 'Ann, Amy', null])
  })

  it('does not mutate the input array', () => {
    const copy = [...sites]
    sortPendingSites(sites, { key: 'site', dir: 'asc' })
    expect(sites).toEqual(copy)
  })

  it('sorts by site name in both directions', () => {
    expect(sortPendingSites(sites, { key: 'site', dir: 'asc' }).map((s) => s.name)).toEqual(['Alpha', 'Bravo', 'Charlie'])
    expect(sortPendingSites(sites, { key: 'site', dir: 'desc' }).map((s) => s.name)).toEqual(['Charlie', 'Bravo', 'Alpha'])
  })

  it('sorts by client with nulls last', () => {
    const withClients = [
      site('Bravo', 5, 'Zed, Zoe', { clientName: 'Planet Sports' }),
      site('Alpha', 10, null, { clientName: null }),
      site('Charlie', 5, 'Ann, Amy', { clientName: 'McDonald’s' }),
    ]
    expect(sortPendingSites(withClients, { key: 'client', dir: 'asc' }).map((s) => s.name)).toEqual(['Charlie', 'Bravo', 'Alpha'])
  })

  it('sorts by area with nulls last', () => {
    expect(sortPendingSites(sites, { key: 'area', dir: 'asc' }).map((s) => s.name)).toEqual(['Bravo', 'Alpha', 'Charlie'])
  })
})

describe('pickCardItems — the reserved unassigned slot (unchanged)', () => {
  it('returns the plain top-N when every site has an owner', () => {
    const ranked = [site('A', 50, 'Anna'), site('B', 40, 'Ben'), site('C', 30, 'Cy'), site('D', 20, 'Dee')]
    expect(pickCardItems(ranked).map((s) => s.name)).toEqual(['A', 'B', 'C'])
  })

  it('returns the plain top-N when an unassigned site already ranks inside it', () => {
    const ranked = [site('A', 50, 'Anna'), site('B', 40, null), site('C', 30, 'Cy'), site('D', 20, null)]
    expect(pickCardItems(ranked).map((s) => s.name)).toEqual(['A', 'B', 'C'])
  })

  it('swaps the last slot for the worst unassigned site otherwise', () => {
    const ranked = [site('A', 500, 'Anna'), site('B', 400, 'Ben'), site('C', 300, 'Cy'), site('D', 15, null), site('E', 10, null)]
    expect(pickCardItems(ranked).map((s) => s.name)).toEqual(['A', 'B', 'D'])
  })

  it('handles fewer ranked sites than the limit', () => {
    expect(pickCardItems([site('A', 5, 'Anna')]).map((s) => s.name)).toEqual(['A'])
  })

  it('handles an empty list', () => {
    expect(pickCardItems([])).toEqual([])
  })
})

import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { _resetOfflineDBForTests, openOfflineDB, idbClear, idbBulkPut, idbPut } from '@/lib/offline/idb'
import type { LocalSession } from '@/lib/offline/local-session'

const session = vi.hoisted(() => ({ current: { kind: 'user', id: 'A' } as LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))

import { searchDetachmentsOffline, searchEmployeesOffline, readAdmittedEmployees } from '@/lib/offline/offline-search'
import type { CachedDetachment, CachedEmployee } from '@/lib/offline/seed-readers'

function det(p: Partial<CachedDetachment> & { id: string; name: string }): CachedDetachment {
  return {
    city: null, area: null, status: 'operational', client_id: null, client_name: null,
    name_lc: p.name.toLowerCase(), ...p,
  }
}
function emp(p: Partial<CachedEmployee> & { id: string; full_name: string }): CachedEmployee {
  return {
    position: null, guard_code: null, status: 'on_duty', photo_url: null,
    detachment_id: null, detachment_name: null, employee_type: null,
    previous_guard_codes: null, name_lc: p.full_name.toLowerCase(), ...p,
  }
}

beforeEach(async () => {
  _resetOfflineDBForTests()
  const db = await openOfflineDB()
  if (db) {
    await idbClear('detachments')
    await idbClear('employees')
    await idbClear('meta')
  }
  session.current = { kind: 'user', id: 'A' }
})

describe('searchDetachmentsOffline', () => {
  beforeEach(async () => {
    await idbBulkPut('detachments', [
      det({ id: 'd1', name: 'Store 149 EDSA', city: 'Quezon City', area: 'NCR', client_name: 'SM Supermalls' }),
      det({ id: 'd2', name: 'Ayala Makati', city: 'Makati', area: 'NCR' }),
      det({ id: 'd3', name: 'Robinsons Cebu', city: 'Cebu City', area: 'Visayas', client_id: 'c9' }),
      det({ id: 'd4', name: 'Old Terminated Post', status: 'terminated' }),
    ])
  })

  it('returns [] for an empty query', async () => {
    expect(await searchDetachmentsOffline('   ')).toEqual([])
  })

  it('matches on name, case-insensitively', async () => {
    const r = await searchDetachmentsOffline('edsa')
    expect(r.map((x) => x.id)).toEqual(['d1'])
  })

  it('matches on city and area', async () => {
    expect((await searchDetachmentsOffline('makati')).map((x) => x.id)).toEqual(['d2'])
    expect((await searchDetachmentsOffline('visayas')).map((x) => x.id)).toEqual(['d3'])
  })

  it('matches on client name', async () => {
    expect((await searchDetachmentsOffline('supermalls')).map((x) => x.id)).toEqual(['d1'])
  })

  it('ANDs multiple tokens', async () => {
    expect((await searchDetachmentsOffline('ayala makati')).map((x) => x.id)).toEqual(['d2'])
    expect(await searchDetachmentsOffline('ayala cebu')).toEqual([])
  })

  it('excludes terminated by default, includes with activeOnly:false', async () => {
    expect(await searchDetachmentsOffline('terminated')).toEqual([])
    expect((await searchDetachmentsOffline('terminated', { activeOnly: false })).map((x) => x.id)).toEqual(['d4'])
  })

  it('filters by clientId', async () => {
    expect((await searchDetachmentsOffline('cebu', { clientId: 'c9' })).map((x) => x.id)).toEqual(['d3'])
    expect(await searchDetachmentsOffline('cebu', { clientId: 'nope' })).toEqual([])
  })

  it('returns the DetachmentSearchResult shape (no name_lc / client_id leak)', async () => {
    const [row] = await searchDetachmentsOffline('edsa')
    expect(Object.keys(row).sort()).toEqual(['area', 'city', 'client_name', 'id', 'name', 'status'])
  })

  it('respects limit', async () => {
    expect((await searchDetachmentsOffline('a', { limit: 1 })).length).toBe(1)
  })

  it('area keeps parity with the server filter', async () => {
    await idbBulkPut('detachments', [
      det({ id: 'm1', name: 'Mall Alpha', area: 'NCR' }),
      det({ id: 'm2', name: 'Mall Beta', area: 'Luzon' }),
    ])
    const hits = await searchDetachmentsOffline('mall', { area: 'Luzon' })
    expect(hits.map((h) => h.id)).toEqual(['m2'])
    expect((await searchDetachmentsOffline('mall')).map((h) => h.id)).toEqual(['m1', 'm2', 'd1']) // d1 matches via its client name
  })
})

describe('searchEmployeesOffline', () => {
  beforeEach(async () => {
    await idbPut('meta', { key: 'employeesOwner', value: 'A' }) // the roster below was seeded for user A
    await idbBulkPut('employees', [
      emp({ id: 'e1', full_name: 'Digu, Zufono C.', guard_code: 'G-100', detachment_id: 'd1', employee_type: 'guard' }),
      emp({ id: 'e2', full_name: 'Dela Cruz, Juan', guard_code: 'G-205', detachment_id: 'd1', employee_type: 'guard' }),
      emp({ id: 'e3', full_name: 'Santos, Maria', guard_code: 'S-001', employee_type: 'supervisor' }),
      emp({ id: 'e4', full_name: 'Reyes, Pedro', guard_code: 'G-300', previous_guard_codes: ['OLD-9'], employee_type: 'guard' }),
      emp({ id: 'e5', full_name: 'Suspended Sam', guard_code: 'G-400', status: 'suspended', employee_type: 'guard' }),
    ])
  })

  it('returns [] for queries shorter than 2 chars', async () => {
    expect(await searchEmployeesOffline('a')).toEqual([])
  })

  it('matches name tokens in any order (AND), case-insensitive', async () => {
    expect((await searchEmployeesOffline('zufono digu')).map((x) => x.id)).toEqual(['e1'])
  })

  it('drops rank prefixes from the name match', async () => {
    expect((await searchEmployeesOffline('sg zufono')).map((x) => x.id)).toEqual(['e1'])
  })

  it('matches guard_code by prefix', async () => {
    expect((await searchEmployeesOffline('G-20')).map((x) => x.id)).toEqual(['e2'])
  })

  it('matches a previous guard code exactly', async () => {
    expect((await searchEmployeesOffline('OLD-9')).map((x) => x.id)).toEqual(['e4'])
  })

  it('filters by statusIn whitelist', async () => {
    // default excludes nobody here (all active except e5 which is "suspended" — still not in the 5 INACTIVE)
    expect((await searchEmployeesOffline('G-400')).map((x) => x.id)).toEqual(['e5'])
    // narrow to on_duty only → e5 (suspended) drops out
    expect(await searchEmployeesOffline('G-400', { statusIn: ['on_duty'] })).toEqual([])
  })

  it('filters by employeeTypes', async () => {
    expect((await searchEmployeesOffline('santos', { employeeTypes: ['supervisor'] })).map((x) => x.id)).toEqual(['e3'])
    expect(await searchEmployeesOffline('santos', { employeeTypes: ['guard'] })).toEqual([])
  })

  it('returns the EmployeeSearchResult shape (no name_lc / employee_type / previous_guard_codes leak)', async () => {
    const [row] = await searchEmployeesOffline('zufono')
    expect(Object.keys(row).sort()).toEqual([
      'detachment_id', 'detachment_name', 'full_name', 'guard_code', 'id', 'photo_url', 'position', 'status',
    ])
  })

  it('respects limit', async () => {
    expect((await searchEmployeesOffline('G-', { limit: 1 })).length).toBe(1)
  })

  // #314. Catches: a typed offline search offering a training-only (office staff) identity that the online search never returns.
  it('never offers office staff to a name, guard-code or previous-code search, whatever the status options say', async () => {
    await idbBulkPut('employees', [
      emp({ id: 'e8', full_name: 'Twin, Olive', guard_code: 'T-700', previous_guard_codes: ['OLD-70'], status: 'office_staff' }),
      emp({ id: 'e9', full_name: 'Twin, Oscar', guard_code: 'T-701', previous_guard_codes: ['OLD-71'] }),
    ])
    for (const opts of [{}, { activeOnly: false }]) {
      expect((await searchEmployeesOffline('twin', opts)).map((x) => x.id)).toEqual(['e9'])
      expect((await searchEmployeesOffline('T-70', opts)).map((x) => x.id)).toEqual(['e9'])
      expect(await searchEmployeesOffline('OLD-70', opts)).toEqual([])
      expect((await searchEmployeesOffline('OLD-71', opts)).map((x) => x.id)).toEqual(['e9'])
    }
    for (const q of ['twin', 'T-70', 'OLD-70']) {
      expect(await searchEmployeesOffline(q, { statusIn: ['office_staff'] })).toEqual([])
    }
  })

  // #310. Catches: the "Recently filed for" chips vanishing offline (an empty query returned nothing), or showing a recent that the
  // picker's own filters (type, status, detachment, the office-staff exclusion) would refuse.
  // Failure caught: a provisional placeholder is offered offline as the inspected guard, or a roster cached before the flag existed offers nobody.
  it('excludePlaceholders drops placeholder rows and keeps rows cached without the flag', async () => {
    await idbClear('employees')
    await idbBulkPut('employees', [
      emp({ id: 'p1', full_name: 'Holder, Real', is_placeholder: false }),
      emp({ id: 'p2', full_name: 'Holder, Older' }),
      emp({ id: 'p3', full_name: 'Holder, Provisional', is_placeholder: true }),
    ])
    await idbPut('meta', { key: 'employeesOwner', value: 'A' })
    expect((await searchEmployeesOffline('Holder', { excludePlaceholders: true })).map((r) => r.id)).toEqual(['p2', 'p1'])
    expect((await searchEmployeesOffline('', { ids: ['p3', 'p1'], excludePlaceholders: true })).map((r) => r.id)).toEqual(['p1'])
    expect((await searchEmployeesOffline('Holder')).map((r) => r.id)).toEqual(['p2', 'p3', 'p1'])
  })

  describe('id lookup (empty query + ids)', () => {
    const ids = ['e4', 'e1', 'e3', 'e5', 'missing']

    it('returns the saved rows whose id is asked for, in the order asked, with no query-length rule', async () => {
      expect((await searchEmployeesOffline('', { ids })).map((x) => x.id)).toEqual(['e4', 'e1', 'e3', 'e5'])
    })

    it('honours the same filters as the name search (deny) and keeps the rest (allow)', async () => {
      expect((await searchEmployeesOffline('', { ids, employeeTypes: ['guard'] })).map((x) => x.id)).toEqual(['e4', 'e1', 'e5'])
      expect((await searchEmployeesOffline('', { ids, statusIn: ['on_duty'] })).map((x) => x.id)).toEqual(['e4', 'e1', 'e3'])
      expect((await searchEmployeesOffline('', { ids, detachmentId: 'd1' })).map((x) => x.id)).toEqual(['e1'])
    })

    it('drops inactive employees by default and office staff always, as the server lookup does', async () => {
      await idbBulkPut('employees', [
        emp({ id: 'e6', full_name: 'Gone, Gary', status: 'resigned' }),
        emp({ id: 'e7', full_name: 'Desk, Olive', status: 'office_staff' }),
      ])
      expect((await searchEmployeesOffline('', { ids: ['e6', 'e7', 'e1'] })).map((x) => x.id)).toEqual(['e1'])
      expect((await searchEmployeesOffline('', { ids: ['e6', 'e7'], activeOnly: false })).map((x) => x.id)).toEqual(['e6'])
    })

    it('an empty query without ids, or with an empty id list, still returns nothing', async () => {
      expect(await searchEmployeesOffline('', {})).toEqual([])
      expect(await searchEmployeesOffline('', { ids: [] })).toEqual([])
    })

    it('a real query ignores ids (the name search is unchanged)', async () => {
      expect((await searchEmployeesOffline('santos', { ids: ['e1'] })).map((x) => x.id)).toEqual(['e3'])
    })

    it("another account's saved roster is never offered", async () => {
      session.current = { kind: 'user', id: 'B' }
      expect(await searchEmployeesOffline('', { ids })).toEqual([])
    })
  })
})

describe('readAdmittedEmployees (A0 stamp)', () => {
  const rows = [emp({ id: 'e1', full_name: 'Roster, Aaron' })]
  beforeEach(async () => {
    await idbBulkPut('employees', rows)
  })

  it('roster seeded for A is returned to A', async () => {
    await idbPut('meta', { key: 'employeesOwner', value: 'A' })
    expect((await readAdmittedEmployees()).map((r) => r.id)).toEqual(['e1'])
  })

  it('roster seeded for SA A is not returned to guard B, unknown or signed-out', async () => {
    await idbPut('meta', { key: 'employeesOwner', value: 'A' })
    for (const s of [{ kind: 'user', id: 'B' }, { kind: 'unknown' }, { kind: 'signed-out' }] as LocalSession[]) {
      session.current = s
      expect(await readAdmittedEmployees()).toEqual([])
    }
  })

  it('an unstamped roster (older build, or a seed that failed before its stamp) is never returned', async () => {
    expect(await readAdmittedEmployees()).toEqual([])
  })

  it("searchEmployeesOffline over A's roster under cookie B finds nothing", async () => {
    await idbPut('meta', { key: 'employeesOwner', value: 'A' })
    session.current = { kind: 'user', id: 'B' }
    expect(await searchEmployeesOffline('roster')).toEqual([])
    session.current = { kind: 'user', id: 'A' }
    expect((await searchEmployeesOffline('roster')).map((r) => r.id)).toEqual(['e1'])
  })
})

describe('readAdmittedEmployees reads owner and rows from ONE snapshot (R5-B2)', () => {
  it('reads meta and employees in a single readonly transaction', async () => {
    await idbBulkPut('employees', [emp({ id: 'e1', full_name: 'Roster, Aaron' })])
    await idbPut('meta', { key: 'employeesOwner', value: 'A' })
    const idb = await import('@/lib/offline/idb')
    const spy = vi.spyOn(idb, 'idbTransaction')
    const getAll = vi.spyOn(idb, 'idbGetAll')
    try {
      expect((await readAdmittedEmployees()).map((r) => r.id)).toEqual(['e1'])
      expect(spy).toHaveBeenCalledTimes(1)
      const [stores, , mode] = spy.mock.calls[0]
      expect([...stores].sort()).toEqual(['employees', 'meta'])
      expect(mode).toBe('readonly')
      expect(getAll).not.toHaveBeenCalledWith('employees') // no separate rows read
    } finally {
      spy.mockRestore()
      getAll.mockRestore()
    }
  })

  it("the snapshot's own owner is what the cookie is compared to: rows stamped B are never returned under cookie A", async () => {
    const idb = await import('@/lib/offline/idb')
    const spy = vi
      .spyOn(idb, 'idbTransaction')
      .mockResolvedValue({ owner: 'B', rows: [emp({ id: 'eB', full_name: 'Roster, Bea' })] })
    try {
      session.current = { kind: 'user', id: 'A' }
      expect(await readAdmittedEmployees()).toEqual([])
      session.current = { kind: 'user', id: 'B' }
      expect((await readAdmittedEmployees()).map((r) => r.id)).toEqual(['eB'])
    } finally {
      spy.mockRestore()
    }
  })

  it('a snapshot that cannot be read admits nothing', async () => {
    const idb = await import('@/lib/offline/idb')
    const spy = vi.spyOn(idb, 'idbTransaction').mockResolvedValue(undefined)
    try {
      expect(await readAdmittedEmployees()).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })
})

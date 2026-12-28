import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { LocalSession } from '@/lib/offline/local-session'
import { _resetOfflineDBForTests, openOfflineDB, idbClear, idbGetAll, idbGet, idbBulkPut, idbPut } from '@/lib/offline/idb'

const session = vi.hoisted(() => ({ current: { kind: 'user', id: 'u1' } as LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))

// Mock the browser-anon readers + the two route fetches (seed-fetch) so the cache logic is
// tested in isolation (no Supabase).
vi.mock('@/lib/offline/seed-readers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/offline/seed-readers')>()
  return {
    ...actual,
    fetchDetachmentsForCache: vi.fn(),
    fetchEmployeesForCache: vi.fn(),
  }
})
// A test can make getCachedIdentity answer with a stale snapshot (an overlapping seed stored a newer row after that read).
const staleRead = vi.hoisted(() => ({ current: undefined as { value: unknown } | undefined }))
vi.mock('@/lib/offline/identity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/offline/identity')>()
  return {
    ...actual,
    getCachedIdentity: async () => (staleRead.current ? (staleRead.current.value as never) : actual.getCachedIdentity()),
  }
})
vi.mock('@/lib/offline/seed-fetch', () => ({
  fetchPickerSeedScope: vi.fn(),
  fetchOfflineIdentity: vi.fn(),
}))

import { fetchDetachmentsForCache, fetchEmployeesForCache } from '@/lib/offline/seed-readers'
import { fetchPickerSeedScope, fetchOfflineIdentity } from '@/lib/offline/seed-fetch'
import { getCachedIdentity, putCachedIdentity } from '@/lib/offline/identity'
import { readAdmittedEmployees } from '@/lib/offline/offline-search'
import {
  seedDetachmentCache,
  seedEmployeeCache,
  seedIdentityCache,
  refreshPickerCache,
  PICKER_CACHE_THROTTLE_MS,
} from '@/lib/offline/picker-cache'

const det = (id: string, name: string) => ({
  id, name, name_lc: name.toLowerCase(), city: null, area: null,
  status: 'operational', client_id: null, client_name: null,
})
const empRow = (id: string, name: string, detId: string) => ({
  id, full_name: name, name_lc: name.toLowerCase(), position: null, guard_code: null,
  status: 'on_duty', photo_url: null, detachment_id: detId, detachment_name: null,
  employee_type: 'guard', previous_guard_codes: null, is_placeholder: false,
})

beforeEach(async () => {
  _resetOfflineDBForTests()
  const db = await openOfflineDB()
  if (db) {
    await idbClear('detachments')
    await idbClear('employees')
    await idbClear('meta')
  }
  vi.clearAllMocks()
  staleRead.current = undefined
  session.current = { kind: 'user', id: 'u1' }
})

describe('seedDetachmentCache', () => {
  it('fetches, replaces the store, and stamps meta', async () => {
    vi.mocked(fetchDetachmentsForCache).mockResolvedValue([det('d1', 'Alpha'), det('d2', 'Bravo')])
    await seedDetachmentCache({ force: true })
    expect((await idbGetAll('detachments')).length).toBe(2)
    const meta = await idbGet<{ key: string; value: number }>('meta', 'detachmentsSyncedAt')
    expect(meta?.value).toBeGreaterThan(0)
  })

  it('throttles: a second non-forced call within the window is a no-op', async () => {
    vi.mocked(fetchDetachmentsForCache).mockResolvedValue([det('d1', 'Alpha')])
    await seedDetachmentCache({ force: true })
    await seedDetachmentCache({ force: false })
    expect(fetchDetachmentsForCache).toHaveBeenCalledTimes(1)
  })

  it('force overrides the throttle', async () => {
    vi.mocked(fetchDetachmentsForCache).mockResolvedValue([det('d1', 'Alpha')])
    await seedDetachmentCache({ force: true })
    await seedDetachmentCache({ force: true })
    expect(fetchDetachmentsForCache).toHaveBeenCalledTimes(2)
  })

  it('clear-then-put replaces stale rows', async () => {
    await idbBulkPut('detachments', [det('old', 'Stale')])
    vi.mocked(fetchDetachmentsForCache).mockResolvedValue([det('d1', 'Fresh')])
    await seedDetachmentCache({ force: true })
    const rows = await idbGetAll<{ id: string }>('detachments')
    expect(rows.map((r) => r.id)).toEqual(['d1'])
  })

  it('skips clear/stamp on an empty fetch (keeps a prior good cache)', async () => {
    await idbBulkPut('detachments', [det('keep', 'Keep')])
    vi.mocked(fetchDetachmentsForCache).mockResolvedValue([])
    await seedDetachmentCache({ force: true })
    expect((await idbGetAll<{ id: string }>('detachments')).map((r) => r.id)).toEqual(['keep'])
    expect(await idbGet('meta', 'detachmentsSyncedAt')).toBeUndefined()
  })
})

describe('seedEmployeeCache', () => {
  it('no-ops when given no detachment ids', async () => {
    await seedEmployeeCache([], { force: true })
    expect(fetchEmployeesForCache).not.toHaveBeenCalled()
  })

  it('fetches scoped guards, replaces the store, stamps meta', async () => {
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('e1', 'Guard One', 'd1')])
    await seedEmployeeCache(['d1'], { force: true })
    expect(fetchEmployeesForCache).toHaveBeenCalledWith(['d1'])
    expect((await idbGetAll('employees')).length).toBe(1)
    expect((await idbGet<{ value: number }>('meta', 'employeesSyncedAt'))?.value).toBeGreaterThan(0)
  })

  it('throttles non-forced calls within the window', async () => {
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('e1', 'Guard One', 'd1')])
    await seedEmployeeCache(['d1'], { force: true })
    await seedEmployeeCache(['d1'], { force: false })
    expect(fetchEmployeesForCache).toHaveBeenCalledTimes(1)
  })

  // Failure caught: a roster saved before `is_placeholder` was cached stays inside the throttle, so the
  // placeholder-excluding offline search offers nobody until the next reconnect.
  it('refreshes a roster cached without is_placeholder even inside the throttle window', async () => {
    vi.mocked(fetchEmployeesForCache).mockResolvedValueOnce([{ ...empRow('e1', 'Guard One', 'd1'), is_placeholder: undefined }])
    await seedEmployeeCache(['d1'], { force: true })
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('e1', 'Guard One', 'd1')])
    await seedEmployeeCache(['d1'], { force: false })
    expect(fetchEmployeesForCache).toHaveBeenCalledTimes(2)
    expect((await readAdmittedEmployees())[0]?.is_placeholder).toBe(false)
  })

  // Failure caught: a failed roster read answers as an empty one, which passes the flag check and keeps the old roster throttled.
  it('refreshes inside the throttle window when the roster read fails', async () => {
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([{ ...empRow('e1', 'Guard One', 'd1'), is_placeholder: undefined }])
    await seedEmployeeCache(['d1'], { force: true })
    const realGetAll = IDBObjectStore.prototype.getAll
    const spy = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'employees') throw new Error('read failed')
      return realGetAll.apply(this, args)
    })
    try {
      await seedEmployeeCache(['d1'], { force: false })
    } finally {
      spy.mockRestore()
    }
    expect(fetchEmployeesForCache).toHaveBeenCalledTimes(2)
  })
})

describe('refreshPickerCache', () => {
  it('seeds detachments and, when canSeedEmployees, the scoped employees', async () => {
    vi.mocked(fetchDetachmentsForCache).mockResolvedValue([det('d1', 'Alpha')])
    vi.mocked(fetchPickerSeedScope).mockResolvedValue({ accessibleDetachmentIds: ['d1'], canSeedEmployees: true })
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('e1', 'Guard One', 'd1')])
    await refreshPickerCache({ force: true })
    expect((await idbGetAll('detachments')).length).toBe(1)
    expect((await idbGetAll('employees')).length).toBe(1)
  })

  it('skips employee seeding when canSeedEmployees is false (e.g. admin)', async () => {
    vi.mocked(fetchDetachmentsForCache).mockResolvedValue([det('d1', 'Alpha')])
    vi.mocked(fetchPickerSeedScope).mockResolvedValue({ accessibleDetachmentIds: [], canSeedEmployees: false })
    await refreshPickerCache({ force: true })
    expect((await idbGetAll('detachments')).length).toBe(1)
    expect(fetchEmployeesForCache).not.toHaveBeenCalled()
  })

  it('never throws when the scope action rejects', async () => {
    vi.mocked(fetchDetachmentsForCache).mockResolvedValue([det('d1', 'Alpha')])
    vi.mocked(fetchPickerSeedScope).mockRejectedValue(new Error('network'))
    await expect(refreshPickerCache({ force: true })).resolves.toBeUndefined()
    // detachments still got cached before the scope call failed
    expect((await idbGetAll('detachments')).length).toBe(1)
  })

  it('exposes a 30-minute throttle constant', () => {
    expect(PICKER_CACHE_THROTTLE_MS).toBe(30 * 60 * 1000)
  })

  it('seeds the identity record into IndexedDB when online', async () => {
    vi.mocked(fetchOfflineIdentity).mockResolvedValue({
      userId: 'u1', employeeId: 'e1', employeeType: 'guard', fullName: 'Juan',
      guardCode: 'G-100', detachmentId: 'd1', detachmentName: 'Store 149',
      shift: 'DS', roles: ['guard'], prescribedHours: null, assignedDetachments: null, seededAt: 1,
    })
    await refreshPickerCache({ force: true })
    const cached = await getCachedIdentity()
    expect(cached?.userId).toBe('u1')
    expect(cached?.detachmentId).toBe('d1')
  })

  it('skips identity write when fetchOfflineIdentity returns null (logged out)', async () => {
    vi.mocked(fetchOfflineIdentity).mockResolvedValue(null)
    await refreshPickerCache({ force: true })
    expect(await getCachedIdentity()).toBeNull()
  })
})

describe('seedIdentityCache on the ordered seed (F2, AT6 analogue)', () => {
  const identityFor = (userId: string, detachmentId: string) => ({
    userId, employeeId: 'e-' + userId, employeeType: 'guard' as const, fullName: 'Name ' + userId,
    guardCode: null, detachmentId, detachmentName: null, shift: 'DS', roles: ['guard'],
    prescribedHours: null, assignedDetachments: null, seededAt: 1,
  })

  it('identity for A is replaced when B signs in, even inside the 30-minute throttle', async () => {
    session.current = { kind: 'user', id: 'A' }
    vi.mocked(fetchOfflineIdentity).mockResolvedValue(identityFor('A', 'dA'))
    await seedIdentityCache({ force: false })
    expect((await getCachedIdentity())?.userId).toBe('A')

    session.current = { kind: 'user', id: 'B' }
    vi.mocked(fetchOfflineIdentity).mockResolvedValue(identityFor('B', 'dB'))
    await seedIdentityCache({ force: false }) // inside the throttle window
    expect(fetchOfflineIdentity).toHaveBeenCalledTimes(2)
    expect((await getCachedIdentity())?.userId).toBe('B')
  })

  it("passes the ordered seed's abort signal to the identity request", async () => {
    session.current = { kind: 'user', id: 'A' }
    vi.mocked(fetchOfflineIdentity).mockResolvedValue(identityFor('A', 'dA'))
    await seedIdentityCache({ force: true })
    expect(vi.mocked(fetchOfflineIdentity).mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal)
  })

  it('still throttles for the same user', async () => {
    session.current = { kind: 'user', id: 'A' }
    vi.mocked(fetchOfflineIdentity).mockResolvedValue(identityFor('A', 'dA'))
    await seedIdentityCache({ force: false })
    await seedIdentityCache({ force: false })
    expect(fetchOfflineIdentity).toHaveBeenCalledTimes(1)
  })

  // #2196: a supervisor whose scope read failed comes back with assignedDetachments null ("unknown"). A cached ADMIN identity (null =
  // every detachment) must not survive that, or the offline picker searches outside the supervisor's scope; a cached supervisor list may.
  describe('a confirmed supervisor whose scope read failed', () => {
    const asUser = (roles: string[], assignedDetachments: { id: string; name: string }[] | null) =>
      ({ ...identityFor('A', 'dA'), roles, assignedDetachments })
    it('replaces a cached admin identity (never keeps the higher privilege)', async () => {
      session.current = { kind: 'user', id: 'A' }
      vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['admin'], null))
      await seedIdentityCache({ force: true })
      vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['supervisor'], null))
      await seedIdentityCache({ force: true })
      const cached = await getCachedIdentity()
      expect(cached?.roles).toEqual(['supervisor'])
      expect(cached?.assignedDetachments).toBeNull()
    })
    const LIST = [{ id: 'd1', name: 'Alpha' }]
    it('keeps a cached supervisor list but applies the fresh roles and profile (R2-B2)', async () => {
      session.current = { kind: 'user', id: 'A' }
      vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['supervisor'], LIST))
      await seedIdentityCache({ force: true })
      vi.mocked(fetchOfflineIdentity).mockResolvedValue({ ...asUser(['supervisor', 'guard'], null), shift: 'NS', detachmentId: 'dZ' })
      await seedIdentityCache({ force: true })
      const cached = await getCachedIdentity()
      expect(cached?.assignedDetachments).toEqual(LIST)
      expect(cached?.roles).toEqual(['supervisor', 'guard'])
      expect(cached?.shift).toBe('NS')
      expect(cached?.detachmentId).toBe('dZ')
    })
    it('a stale empty snapshot read before the lock does not overwrite a list stored by the time the answer arrives (R2-B3)', async () => {
      session.current = { kind: 'user', id: 'A' }
      vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['supervisor'], null))
      await seedIdentityCache({ force: true }) // stored: a scope-unknown supervisor, no list
      expect((await getCachedIdentity())?.assignedDetachments).toBeNull()
      // the answer arrives after another tab stored a good list
      vi.mocked(fetchOfflineIdentity).mockImplementation(async () => {
        await putCachedIdentity({ ...asUser(['supervisor'], LIST), seededAt: 2 })
        return asUser(['supervisor'], null)
      })
      await seedIdentityCache({ force: true })
      expect((await getCachedIdentity())?.assignedDetachments).toEqual(LIST)
    })
    it('a stored list that an overlapping seed committed after this answer was read is kept: the merge runs against the row read in the commit (R3-B1)', async () => {
      session.current = { kind: 'user', id: 'A' }
      vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['supervisor'], null))
      await seedIdentityCache({ force: true }) // stored: scope-unknown, no list
      const before = await getCachedIdentity()
      vi.mocked(fetchOfflineIdentity).mockImplementation(async () => {
        // the other, earlier-started request commits a list while this one is in flight; any read this one made earlier saw the old row
        await putCachedIdentity({ ...asUser(['supervisor'], LIST), seededAt: 2 })
        staleRead.current = { value: before }
        return asUser(['supervisor'], null)
      })
      await seedIdentityCache({ force: true })
      staleRead.current = undefined
      expect((await getCachedIdentity())?.assignedDetachments).toEqual(LIST)
    })
    it('a read error on the stored row does not erase a stored list (R3-B1)', async () => {
      session.current = { kind: 'user', id: 'A' }
      vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['supervisor'], LIST))
      await seedIdentityCache({ force: true })
      vi.mocked(fetchOfflineIdentity).mockImplementation(async () => {
        staleRead.current = { value: null } // idbGet answers "nothing" on a read error
        return asUser(['supervisor'], null)
      })
      await seedIdentityCache({ force: true })
      staleRead.current = undefined
      expect((await getCachedIdentity())?.assignedDetachments).toEqual(LIST)
    })
    it('the scope-unknown identity and the throttle-stamp delete are written in ONE transaction (R3-B2)', async () => {
      session.current = { kind: 'user', id: 'A' }
      vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['supervisor'], LIST))
      await seedIdentityCache({ force: true })
      const identityTx: unknown[] = []
      const stampTx: unknown[] = []
      const realPut = IDBObjectStore.prototype.put
      const realDelete = IDBObjectStore.prototype.delete
      const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, v: unknown, k?: IDBValidKey) {
        if ((v as { key?: string })?.key === 'identity') identityTx.push(this.transaction)
        return realPut.call(this, v, k)
      })
      const delSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, k: IDBValidKey | IDBKeyRange) {
        if (k === 'identitySyncedAt') stampTx.push(this.transaction)
        return realDelete.call(this, k)
      })
      try {
        vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['supervisor'], null))
        await seedIdentityCache({ force: true })
      } finally {
        putSpy.mockRestore()
        delSpy.mockRestore()
      }
      expect(identityTx).toHaveLength(1)
      expect(stampTx).toHaveLength(1)
      expect(stampTx[0]).toBe(identityTx[0])
    })
    it('applying a scope-unknown answer resets the throttle stamp so the next mount retries (R2-B4)', async () => {
      session.current = { kind: 'user', id: 'A' }
      vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['supervisor'], LIST))
      await seedIdentityCache({ force: true })
      expect(await idbGet('meta', 'identitySyncedAt')).toBeDefined()
      vi.mocked(fetchOfflineIdentity).mockResolvedValue(asUser(['supervisor'], null))
      await seedIdentityCache({ force: true })
      expect(await idbGet('meta', 'identitySyncedAt')).toBeUndefined()
      await seedIdentityCache({ force: false }) // inside the 30 minutes, yet it asks again
      expect(fetchOfflineIdentity).toHaveBeenCalledTimes(3)
    })
  })

  it('a delayed identity answer for A is dropped after B signed in', async () => {
    session.current = { kind: 'user', id: 'A' }
    let release!: (v: ReturnType<typeof identityFor>) => void
    vi.mocked(fetchOfflineIdentity).mockReturnValue(new Promise((r) => (release = r)))
    const run = seedIdentityCache({ force: true })
    await vi.waitFor(() => expect(fetchOfflineIdentity).toHaveBeenCalled())
    session.current = { kind: 'user', id: 'B' }
    release(identityFor('A', 'dA'))
    await run
    expect(await getCachedIdentity()).toBeNull()
    expect(await idbGet('meta', 'identitySyncedAt')).toBeUndefined()
  })

  it('does nothing when the cookie is unknown or signed-out', async () => {
    session.current = { kind: 'unknown' }
    await seedIdentityCache({ force: true })
    session.current = { kind: 'signed-out' }
    await seedIdentityCache({ force: true })
    expect(fetchOfflineIdentity).not.toHaveBeenCalled()
  })
})

describe('seedEmployeeCache stamps the roster with its owner (Task 12b, Fable F3b)', () => {
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id)

  it('stamps the roster for the user it was fetched under, and that user reads it', async () => {
    session.current = { kind: 'user', id: 'A' }
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('e1', 'Guard One', 'd1')])
    await seedEmployeeCache(['d1'], { force: true })
    expect((await idbGet<{ value: string }>('meta', 'employeesOwner'))?.value).toBe('A')
    expect(ids(await readAdmittedEmployees())).toEqual(['e1'])
  })

  it("seed under B replaces A's rows and stamp, even inside the throttle", async () => {
    session.current = { kind: 'user', id: 'A' }
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('eA', 'Guard A', 'd1')])
    await seedEmployeeCache(['d1'], { force: true })
    session.current = { kind: 'user', id: 'B' }
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('eB', 'Guard B', 'd2')])
    await seedEmployeeCache(['d2'], { force: false })
    expect(fetchEmployeesForCache).toHaveBeenCalledTimes(2)
    expect(ids(await idbGetAll('employees'))).toEqual(['eB'])
    expect(ids(await readAdmittedEmployees())).toEqual(['eB'])
  })

  it('cookie changes to B during the employee fetch -> rows not written', async () => {
    session.current = { kind: 'user', id: 'A' }
    await idbBulkPut('employees', [empRow('old', 'Old', 'd1')])
    await idbPut('meta', { key: 'employeesOwner', value: 'A' })
    let release!: (v: ReturnType<typeof empRow>[]) => void
    vi.mocked(fetchEmployeesForCache).mockReturnValue(new Promise((r) => (release = r)))
    const run = seedEmployeeCache(['d1'], { force: true })
    await vi.waitFor(() => expect(fetchEmployeesForCache).toHaveBeenCalled())
    session.current = { kind: 'user', id: 'B' }
    release([empRow('eA', 'Guard A', 'd1')])
    await run
    expect(ids(await idbGetAll('employees'))).toEqual(['old'])
    expect((await idbGet<{ value: string }>('meta', 'employeesOwner'))?.value).toBe('A')
  })

  it('cookie changes to B during the scope fetch -> rows not written (U0 captured before it)', async () => {
    session.current = { kind: 'user', id: 'A' }
    vi.mocked(fetchDetachmentsForCache).mockResolvedValue([det('d1', 'Alpha')])
    vi.mocked(fetchOfflineIdentity).mockResolvedValue(null)
    vi.mocked(fetchPickerSeedScope).mockImplementation(async () => {
      session.current = { kind: 'user', id: 'B' } // swaps while A's scope request is in flight
      return { accessibleDetachmentIds: ['d1'], canSeedEmployees: true }
    })
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('eA', 'Guard A', 'd1')])
    await refreshPickerCache({ force: true })
    expect(await idbGetAll('employees')).toEqual([])
    expect(await idbGet('meta', 'employeesOwner')).toBeUndefined()
  })

  it('the commit transaction cannot complete -> the roster and its stamp are both unchanged (rows and stamp land together)', async () => {
    session.current = { kind: 'user', id: 'A' }
    await idbBulkPut('employees', [empRow('old', 'Old', 'd1')])
    await idbPut('meta', { key: 'employeesOwner', value: 'A' })
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('e1', 'Guard One', 'd1')])
    const idb = await import('@/lib/offline/idb')
    const spy = vi.spyOn(idb, 'idbTransaction').mockResolvedValue(undefined)
    await seedEmployeeCache(['d1'], { force: true })
    spy.mockRestore()
    expect(ids(await idbGetAll('employees'))).toEqual(['old'])
    expect((await idbGet<{ value: string }>('meta', 'employeesOwner'))?.value).toBe('A')
  })

  it("a commit that cannot complete never replaces another owner's rows under their stamp", async () => {
    session.current = { kind: 'user', id: 'B' }
    await idbBulkPut('employees', [empRow('eA', 'Guard A', 'd1')])
    await idbPut('meta', { key: 'employeesOwner', value: 'A' })
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('eB', 'Guard B', 'd2')])
    const idb = await import('@/lib/offline/idb')
    const spy = vi.spyOn(idb, 'idbTransaction').mockResolvedValue(undefined)
    await seedEmployeeCache(['d2'], { force: true })
    spy.mockRestore()
    expect(ids(await idbGetAll('employees'))).toEqual(['eA'])
    expect((await idbGet<{ value: string }>('meta', 'employeesOwner'))?.value).toBe('A')
  })
})

describe('seedEmployeeCache commits rows and owner stamp in ONE transaction (R1-B1)', () => {
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id)
  const A = { kind: 'user', id: 'A' } as LocalSession
  const B = { kind: 'user', id: 'B' } as LocalSession

  // The cookie is read at entry (1), after the last fetch (2) and, when the commit re-reads it
  // inside its transaction, a third time. `atCommit` decides what that third read sees.
  function cookieReadsAsAThenFlipsAtCommit(atCommit: () => LocalSession) {
    let reads = 0
    Object.defineProperty(session, 'current', {
      configurable: true,
      get: () => (++reads >= 3 ? atCommit() : A),
      set: (v: LocalSession) => Object.defineProperty(session, 'current', { value: v, writable: true, configurable: true }),
    })
  }

  async function seedOldRosterFor(user: string) {
    await idbBulkPut('employees', [empRow('old', 'Old', 'd1')])
    await idbPut('meta', { key: 'employeesOwner', value: user })
  }

  it('the cookie flips to B at commit -> nothing is written, the prior roster and stamp stay', async () => {
    await seedOldRosterFor('A')
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('eA', 'Guard A', 'd1')])
    cookieReadsAsAThenFlipsAtCommit(() => B)
    await seedEmployeeCache(['d1'], { force: true })
    expect(ids(await idbGetAll('employees'))).toEqual(['old'])
    expect((await idbGet<{ value: string }>('meta', 'employeesOwner'))?.value).toBe('A')
  })

  it('a sign-out latch set at commit -> nothing is written', async () => {
    const { markSignedOutLatch, resetSignedOutLatchForTests } = await import('@/lib/offline/notices')
    await seedOldRosterFor('A')
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('eA', 'Guard A', 'd1')])
    cookieReadsAsAThenFlipsAtCommit(() => {
      markSignedOutLatch('A', null, 'a1')
      return A
    })
    try {
      await seedEmployeeCache(['d1'], { force: true })
      expect(ids(await idbGetAll('employees'))).toEqual(['old'])
    } finally {
      resetSignedOutLatchForTests()
    }
  })

  it('a roster write that fails midway leaves the prior roster AND its stamp untouched (no mixed roster)', async () => {
    session.current = A
    await seedOldRosterFor('A')
    // A row with no `id` cannot be stored: the put throws inside the commit.
    vi.mocked(fetchEmployeesForCache).mockResolvedValue([empRow('eA', 'Guard A', 'd1'), {} as ReturnType<typeof empRow>])
    await seedEmployeeCache(['d1'], { force: true })
    expect(ids(await idbGetAll('employees'))).toEqual(['old'])
    expect((await idbGet<{ value: string }>('meta', 'employeesOwner'))?.value).toBe('A')
  })
})

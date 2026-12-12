import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  openOfflineDB, idbGet, idbGetAll, idbGetAllChecked, idbPut, idbPutChecked, idbDelete, idbBulkPut, idbClear, idbMetaTransaction, idbTransaction,
  _resetOfflineDBForTests,
} from '@/lib/offline/idb'

describe('idb wrapper', () => {
  beforeEach(async () => {
    _resetOfflineDBForTests()
    // fake-indexeddb persists across tests within a file; clear the stores.
    const db = await openOfflineDB()
    if (db) {
      await idbClear('queue'); await idbClear('detachments')
      await idbClear('employees'); await idbClear('meta')
    }
  })

  it('opens the db with the four stores', async () => {
    const db = await openOfflineDB()
    expect(db).not.toBeNull()
    expect(Array.from(db!.objectStoreNames).sort()).toEqual(
      ['detachments', 'employees', 'meta', 'queue'],
    )
  })

  it('put / get round-trips a value by keyPath id', async () => {
    await idbPut('queue', { id: 'a', n: 1 })
    expect(await idbGet('queue', 'a')).toEqual({ id: 'a', n: 1 })
  })

  it('getAll returns every row; delete removes one', async () => {
    await idbPut('queue', { id: 'a' })
    await idbPut('queue', { id: 'b' })
    expect((await idbGetAll('queue')).length).toBe(2)
    await idbDelete('queue', 'a')
    const rows = await idbGetAll<{ id: string }>('queue')
    expect(rows.map((r) => r.id)).toEqual(['b'])
  })

  it('bulkPut writes many in one transaction', async () => {
    await idbBulkPut('detachments', [{ id: '1' }, { id: '2' }, { id: '3' }])
    expect((await idbGetAll('detachments')).length).toBe(3)
  })

  it('idbPut resolves true on success', async () => {
    expect(await idbPut('meta', { key: 'k', v: 1 })).toBe(true)
  })

  it('get returns undefined for a missing key', async () => {
    expect(await idbGet('queue', 'nope')).toBeUndefined()
  })
})

describe('idbMetaTransaction', () => {
  beforeEach(async () => {
    _resetOfflineDBForTests()
    await idbClear('meta')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    _resetOfflineDBForTests()
  })

  it('two puts in one transaction are visible together', async () => {
    const result = await idbMetaTransaction<string>((store, done) => {
      store.put({ key: 'seed:x', value: 1 })
      store.put({ key: 'dataOwner', value: 'u-a' })
      done('committed')
    })
    expect(result).toBe('committed')
    expect(await idbGet('meta', 'seed:x')).toEqual({ key: 'seed:x', value: 1 })
    expect(await idbGet('meta', 'dataOwner')).toEqual({ key: 'dataOwner', value: 'u-a' })
  })

  it('work may chain request callbacks (read, then write in the same transaction)', async () => {
    await idbPut('meta', { key: 'seed:x', value: 1 })
    const result = await idbMetaTransaction<number>((store, done) => {
      const req = store.get('seed:x')
      req.onsuccess = () => {
        const next = (req.result.value as number) + 1
        store.put({ key: 'seed:x', value: next })
        done(next)
      }
    })
    expect(result).toBe(2)
    expect(await idbGet('meta', 'seed:x')).toEqual({ key: 'seed:x', value: 2 })
  })

  it('an abort inside work leaves neither put', async () => {
    const result = await idbMetaTransaction<string>((store, done) => {
      store.put({ key: 'seed:x', value: 1 })
      store.put({ key: 'dataOwner', value: 'u-a' })
      done('committed') // the caller must not be told "committed" for an aborted commit
      store.transaction.abort()
    })
    expect(result).toBeUndefined()
    expect(await idbGet('meta', 'seed:x')).toBeUndefined()
    expect(await idbGet('meta', 'dataOwner')).toBeUndefined()
  })

  it('work throwing leaves neither put and resolves undefined', async () => {
    const result = await idbMetaTransaction<string>((store) => {
      store.put({ key: 'seed:x', value: 1 })
      throw new Error('boom')
    })
    expect(result).toBeUndefined()
    expect(await idbGet('meta', 'seed:x')).toBeUndefined()
  })

  it('resolves undefined when done is never called', async () => {
    const result = await idbMetaTransaction<string>((store) => {
      store.put({ key: 'seed:x', value: 1 })
    })
    expect(result).toBeUndefined()
  })

  it('returns undefined with no IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined)
    _resetOfflineDBForTests()
    const work = vi.fn()
    expect(await idbMetaTransaction<string>(work)).toBeUndefined()
    expect(work).not.toHaveBeenCalled()
  })
})

describe('idbTransaction mode', () => {
  beforeEach(async () => {
    _resetOfflineDBForTests()
    await idbClear('meta')
    await idbClear('employees')
  })
  afterEach(() => _resetOfflineDBForTests())

  it('a readonly transaction over two stores reads both and refuses a write (nothing lands)', async () => {
    await idbPut('meta', { key: 'k', value: 1 })
    await idbBulkPut('employees', [{ id: 'e1' } as never])
    const read = await idbTransaction<[unknown, unknown]>(['meta', 'employees'], (tx, done) => {
      const m = tx.objectStore('meta').get('k')
      m.onsuccess = () => {
        const e = tx.objectStore('employees').getAll()
        e.onsuccess = () => done([m.result, e.result])
      }
    }, 'readonly')
    expect(read).toEqual([{ key: 'k', value: 1 }, [{ id: 'e1' }]])
    const wrote = await idbTransaction<true>(['meta'], (tx, done) => {
      tx.objectStore('meta').put({ key: 'k2', value: 2 })
      done(true)
    }, 'readonly')
    expect(wrote).toBeUndefined()
    expect(await idbGet('meta', 'k2')).toBeUndefined()
  })
})

describe('idbGetAllChecked', () => {
  beforeEach(async () => {
    _resetOfflineDBForTests()
    await idbClear('queue')
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('answers the rows, and ok with no rows for a genuinely empty store', async () => {
    expect(await idbGetAllChecked('queue')).toEqual({ ok: true, rows: [] })
    await idbPut('queue', { id: 'a' })
    expect(await idbGetAllChecked('queue')).toEqual({ ok: true, rows: [{ id: 'a' }] })
  })

  it('an aborted transaction is a failed read (database opened), not an empty store', async () => {
    await idbPut('queue', { id: 'a' })
    const orig = IDBObjectStore.prototype.getAll
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['getAll']>) {
      const req = orig.apply(this, args)
      const tx = this.transaction
      queueMicrotask(() => tx.abort())
      return req
    })
    expect(await idbGetAllChecked('queue')).toEqual({ ok: false, unavailable: false })
    expect(await idbGetAll('queue')).toEqual([]) // the unchecked read cannot tell the difference
  })

  it('a transaction that throws is a failed read', async () => {
    await openOfflineDB()
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => { throw new DOMException('x', 'NotFoundError') })
    expect(await idbGetAllChecked('queue')).toEqual({ ok: false, unavailable: false })
  })

  it('a database that cannot be opened is unavailable', async () => {
    _resetOfflineDBForTests() // drop the connection the beforeEach opened
    vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new Error('blocked') })
    expect(await idbGetAllChecked('queue')).toEqual({ ok: false, unavailable: true })
  })
})

describe('idb connection recovery', () => {
  beforeEach(async () => {
    _resetOfflineDBForTests()
    await idbClear('queue')
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('reopens after the browser closes the connection (onclose)', async () => {
    const first = await openOfflineDB()
    first!.close() // a closed connection: every transaction on it throws InvalidStateError
    first!.onclose!(new Event('close')) // what the browser fires when it closes one abnormally
    expect(await idbPut('queue', { id: 'a' })).toBe(true)
    const second = await openOfflineDB()
    expect(second).not.toBe(first)
    expect(await idbGet('queue', 'a')).toEqual({ id: 'a' })
  })

  it('reopens after a transaction throws InvalidStateError: the call that discovers it succeeds', async () => {
    const first = await openOfflineDB()
    first!.close() // closed without an event: only the thrown transaction() reveals it
    expect(await idbPut('queue', { id: 'a' })).toBe(true) // reopened once and retried inside the helper
    expect(await idbPut('queue', { id: 'b' })).toBe(true)
    expect(await openOfflineDB()).not.toBe(first)
    expect((await idbGetAll<{ id: string }>('queue')).map((r) => r.id)).toEqual(['a', 'b'])
  })

  it('every helper that starts a transaction recovers on the call that finds the dead connection', async () => {
    await idbPut('queue', { id: 'a' })
    await idbPut('meta', { key: 'k', v: 1 })
    const kill = async () => { (await openOfflineDB())!.close() }
    await kill()
    expect(await idbGet('queue', 'a')).toEqual({ id: 'a' })
    await kill()
    expect(await idbGetAll('queue')).toEqual([{ id: 'a' }])
    await kill()
    expect(await idbGetAllChecked('queue')).toEqual({ ok: true, rows: [{ id: 'a' }] })
    await kill()
    expect(await idbBulkPut('queue', [{ id: 'b' }, { id: 'c' }])).toBe(true)
    await kill()
    expect(await idbDelete('queue', 'b')).toBe(true)
    await kill()
    expect(await idbMetaTransaction<string>((store, done) => { store.put({ key: 'k2', v: 2 }); done('ok') })).toBe('ok')
    await kill()
    expect(await idbTransaction<string>(['queue', 'meta'], (tx, done) => { tx.objectStore('queue').put({ id: 'd' }); done('ok') })).toBe('ok')
    await kill()
    expect(await idbClear('meta')).toBe(true)
    expect((await idbGetAll<{ id: string }>('queue')).map((r) => r.id).sort()).toEqual(['a', 'c', 'd'])
  })

  it('a connection lost with another error name (UnknownError) is reopened and retried too', async () => {
    const first = await openOfflineDB()
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => { throw new DOMException('x', 'UnknownError') })
    expect(await idbPut('queue', { id: 'a' })).toBe(true)
    expect(spy).toHaveBeenCalledTimes(2)
    spy.mockRestore()
    expect(await openOfflineDB()).not.toBe(first)
    expect(await idbGet('queue', 'a')).toEqual({ id: 'a' })
  })

  it('reopens after versionchange (another tab upgrading the database)', async () => {
    const first = await openOfflineDB()
    first!.onversionchange!(new Event('versionchange') as IDBVersionChangeEvent) // the connection is closed so the other tab can upgrade
    expect(await idbPut('queue', { id: 'a' })).toBe(true)
    expect(await openOfflineDB()).not.toBe(first)
  })

  it('QuotaExceededError is not retried: it degrades as before and keeps the connection', async () => {
    const first = await openOfflineDB()
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => { throw new DOMException('x', 'QuotaExceededError') })
    expect(await idbPut('queue', { id: 'a' })).toBe(false)
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
    expect(await openOfflineDB()).toBe(first)
  })

  it('one reopen and retry only: a retry that also fails degrades once, no loop', async () => {
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => { throw new DOMException('x', 'InvalidStateError') })
    expect(await idbPut('queue', { id: 'a' })).toBe(false)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(await idbGetAll('queue')).toEqual([])
    expect(spy).toHaveBeenCalledTimes(4) // the next call gets its own single retry
    expect(await idbGetAllChecked('queue')).toEqual({ ok: false, unavailable: false })
    spy.mockRestore()
    expect(await idbPut('queue', { id: 'b' })).toBe(true) // and the tab recovers once the browser does
  })

  it('a dead connection whose reopen finds no database is unavailable, not a failed read', async () => {
    const first = await openOfflineDB()
    first!.close() // dead, and now storage is blocked: the reopen yields null
    vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })
    expect(await idbGetAllChecked('queue')).toEqual({ ok: false, unavailable: true })
  })

  it('a throw that is not InvalidStateError keeps the connection', async () => {
    const first = await openOfflineDB()
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => { throw new DOMException('x', 'NotFoundError') })
    expect(await idbPut('queue', { id: 'a' })).toBe(false)
    spy.mockRestore()
    expect(await openOfflineDB()).toBe(first)
  })
})

describe('openOfflineDB: a failed open is not remembered (#1954)', () => {
  beforeEach(async () => {
    _resetOfflineDBForTests()
    await idbClear('queue')
    _resetOfflineDBForTests()
  })
  afterEach(() => { vi.restoreAllMocks() })

  /** An IDBOpenDBRequest stand-in that settles on a later microtask, as a real one settles on a later task. */
  function fakeRequest(settle: (req: any) => void): IDBOpenDBRequest {
    const req: any = {}
    queueMicrotask(() => settle(req))
    return req as IDBOpenDBRequest
  }

  it('an open that throws is retried on the next call, and the success is then memoised', async () => {
    const open = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => { throw new DOMException('x', 'SecurityError') })
    expect(await openOfflineDB()).toBeNull()
    const db = await openOfflineDB() // the real open: a failed attempt must not stick for the life of the tab
    expect(db).not.toBeNull()
    expect(await openOfflineDB()).toBe(db)
    expect(open).toHaveBeenCalledTimes(2) // the failure, one retry; the third call reuses the open connection
  })

  it('an open whose request errors is retried on the next call', async () => {
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => fakeRequest((req) => req.onerror?.()))
    expect(await openOfflineDB()).toBeNull()
    expect(await idbPut('queue', { id: 'a' })).toBe(true)
    expect(await idbGet('queue', 'a')).toEqual({ id: 'a' })
  })

  // A blocked open stays PENDING in a real browser (open requests for one database are processed in order, so a
  // second open queues behind it and never settles while the block lasts). The fake keeps its request pending.
  function blockedOpen() {
    const real = indexedDB.open.bind(indexedDB)
    const reqs: any[] = []
    const open = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      const req: any = {}
      reqs.push(req)
      queueMicrotask(() => req.onblocked?.())
      return req as IDBOpenDBRequest
    })
    const grant = async () => {
      const db = await new Promise<IDBDatabase>((res) => { const r = real('eaglewatch-offline', 1); r.onsuccess = () => res(r.result) })
      reqs[0].result = db
      reqs[0].onsuccess?.()
      return db
    }
    return { open, reqs, grant }
  }

  it('a blocked open degrades to null and stays that way, with no second open issued, while its request is pending', async () => {
    const { open } = blockedOpen()
    expect(await openOfflineDB()).toBeNull()
    expect(await openOfflineDB()).toBeNull() // not a second indexedDB.open that would queue behind the block and never settle
    expect(await idbPut('queue', { id: 'a' })).toBe(false) // helpers degrade at once instead of hanging
    expect(await idbGetAllChecked('queue')).toEqual({ ok: false, unavailable: true })
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('a blocked open that is later granted is ADOPTED: memoised, handlers wired, not closed, not reopened', async () => {
    const { open, grant } = blockedOpen()
    expect(await openOfflineDB()).toBeNull()
    const late = await grant()
    const close = vi.spyOn(late, 'close')
    expect(await openOfflineDB()).toBe(late)
    expect(open).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    expect(await idbPut('queue', { id: 'a' })).toBe(true)
    expect(late.onclose).toBeTypeOf('function')
    expect(late.onversionchange).toBeTypeOf('function')
    late.onversionchange!(new Event('versionchange') as IDBVersionChangeEvent) // and it is forgotten like any adopted connection
    expect(await openOfflineDB()).not.toBe(late)
  })

  it('a blocked open that later errors is forgotten: the next call opens again', async () => {
    const { open, reqs } = blockedOpen()
    expect(await openOfflineDB()).toBeNull()
    reqs[0].onerror?.()
    const db = await openOfflineDB()
    expect(db).not.toBeNull()
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('callers during one in-flight open share it, a failed one included; the next call after it settles retries', async () => {
    const open = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => fakeRequest((req) => req.onerror?.()))
    const [a, b, c] = await Promise.all([openOfflineDB(), openOfflineDB(), openOfflineDB()])
    expect([a, b, c]).toEqual([null, null, null])
    expect(open).toHaveBeenCalledTimes(1) // one attempt, not one per concurrent caller
    const [d, e] = await Promise.all([openOfflineDB(), openOfflineDB()])
    expect(d).not.toBeNull()
    expect(e).toBe(d)
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('a dead connection whose first reopen fails once recovers on the next call', async () => {
    const first = await openOfflineDB()
    first!.close()
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => { throw new DOMException('x', 'UnknownError') })
    expect(await idbPut('queue', { id: 'a' })).toBe(false) // the reopen failed: not written
    expect(await idbPut('queue', { id: 'a' })).toBe(true) // the tab is not dead until reload
  })
})

describe('idbPutChecked: a write reports its own outcome (#1962)', () => {
  beforeEach(async () => {
    _resetOfflineDBForTests()
    await idbClear('queue')
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('committed on success, and the row is there', async () => {
    expect(await idbPutChecked('queue', { id: 'a' })).toEqual({ status: 'committed' })
    expect(await idbGet('queue', 'a')).toEqual({ id: 'a' })
  })

  it('unavailable, with nothing attempted, when there is no database', async () => {
    _resetOfflineDBForTests()
    vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })
    const tx = vi.spyOn(IDBDatabase.prototype, 'transaction')
    expect(await idbPutChecked('queue', { id: 'a' })).toEqual({ status: 'unavailable', hadConnection: false })
    expect(tx).not.toHaveBeenCalled()
  })

  it('unavailable, hadConnection, when a dead connection is reopened and the reopen finds no database', async () => {
    const first = await openOfflineDB()
    first!.close()
    vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })
    expect(await idbPutChecked('queue', { id: 'a' })).toEqual({ status: 'unavailable', hadConnection: true })
  })

  it('hadConnection is per tab load: a reset (a fresh tab) forgets that a database was ever open', async () => {
    await openOfflineDB()
    _resetOfflineDBForTests()
    vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })
    expect(await idbPutChecked('queue', { id: 'a' })).toEqual({ status: 'unavailable', hadConnection: false })
  })

  it('failed/connection when the connection stays dead through the one reopen and retry', async () => {
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => { throw new DOMException('x', 'InvalidStateError') })
    expect(await idbPutChecked('queue', { id: 'a' })).toEqual({ status: 'failed', reason: 'connection' })
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('failed/quota when the transaction cannot start for want of quota (and the connection is kept)', async () => {
    const first = await openOfflineDB()
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => { throw new DOMException('x', 'QuotaExceededError') })
    expect(await idbPutChecked('queue', { id: 'a' })).toEqual({ status: 'failed', reason: 'quota' })
    expect(await openOfflineDB()).toBe(first)
  })

  it('failed/quota when the transaction aborts with QuotaExceededError', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore) {
      const tx = this.transaction as any
      queueMicrotask(() => {
        Object.defineProperty(tx, 'error', { value: new DOMException('full', 'QuotaExceededError'), configurable: true })
        tx.abort()
      })
      return {} as IDBRequest
    })
    expect(await idbPutChecked('queue', { id: 'a' })).toEqual({ status: 'failed', reason: 'quota' })
    expect(await idbGet('queue', 'a')).toBeUndefined()
  })

  it('failed/other for any other abort or start failure on a live database', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore) {
      this.transaction.abort()
      return {} as IDBRequest
    })
    expect(await idbPutChecked('queue', { id: 'a' })).toEqual({ status: 'failed', reason: 'other' })
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => { throw new DOMException('x', 'NotFoundError') })
    expect(await idbPutChecked('queue', { id: 'a' })).toEqual({ status: 'failed', reason: 'other' })
  })

  it('the boolean helpers keep their answers (true only when committed)', async () => {
    expect(await idbPut('queue', { id: 'a' })).toBe(true)
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => { throw new DOMException('x', 'QuotaExceededError') })
    expect(await idbPut('queue', { id: 'b' })).toBe(false)
  })
})

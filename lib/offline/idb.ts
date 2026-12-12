// lib/offline/idb.ts
// Minimal promise wrapper over one IndexedDB database (spec §4.1). No `idb` /
// `dexie` dependency — the surface we need is tiny. Every function degrades to
// a safe no-op (returns [] / undefined / false) when IndexedDB is unavailable
// (SSR, private mode, locked-down webview) or a transaction aborts. NEVER
// throws to callers — same defensive posture as lib/forms/draft-storage.ts.

const DB_NAME = 'eaglewatch-offline'
const DB_VERSION = 1

export type OfflineStore = 'queue' | 'detachments' | 'employees' | 'meta'

let dbPromise: Promise<IDBDatabase | null> | null = null
/** The open connection dbPromise resolved to (null while opening or after it was dropped). */
let openDb: IDBDatabase | null = null
/**
 * True once an open has SUCCEEDED in this tab load. It tells "there never was a database here" (site data
 * blocked: nothing will change until a browser setting does) from "one was open and a later reopen found none"
 * (a transient fault: a second tap can save). It is never cleared by a dropped connection, only by a reload
 * (or the test reset), because the point is what this tab has already seen work.
 */
let everConnected = false

/**
 * Drop the memoised connection if it is `db`, so the next call reopens. A browser can close a connection
 * under us (storage cleared, the profile's data deleted, a version change from another tab) and from then on
 * every `db.transaction()` throws InvalidStateError; without this the tab would stay dead until reload.
 */
function forgetConnection(db: IDBDatabase): void {
  if (openDb !== db) return
  openDb = null
  dbPromise = null
  try { db.close() } catch { /* already closed */ }
}

/**
 * Error names a dead connection throws from `db.transaction()`: InvalidStateError (closed or closing) and
 * UnknownError (the browser lost the backing store). Anything else leaves the connection usable and is not
 * retried: a missing store (NotFoundError) or a full disk (QuotaExceededError) would fail the same way again.
 */
const CONNECTION_LOSS = new Set(['InvalidStateError', 'UnknownError'])

function isConnectionLoss(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name
  return typeof name === 'string' && CONNECTION_LOSS.has(name)
}

/**
 * Open a transaction and hand it to `run` (synchronously, so it is still active), resolving whatever `run`
 * passes to `resolve`. The one place every helper starts a transaction:
 *  - IndexedDB unavailable: `unavailable`.
 *  - The transaction cannot start because the memoised connection is dead (see CONNECTION_LOSS): forget it,
 *    reopen ONCE and retry, so the call that discovers the dead connection succeeds instead of degrading
 *    (enqueue would otherwise show "storage full" for a report that saves on a second tap). A retry that also
 *    fails degrades like any other failure; there is no loop. A reopen that finds no database at all is
 *    `unavailable`, not `failed`.
 *    `unavailable` is a thunk so a caller can read module state (`everConnected`) when it is actually returned.
 *  - Any other failure to start, or `run` throwing: `failed` (`startFailure(e)` when the caller wants the thrown
 *    error told apart, for a start that failed; the second of two connection losses included). Never throws to the caller.
 */
async function withTx<R>(
  stores: string | string[],
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction, resolve: (value: R) => void) => void,
  failed: R,
  unavailable: () => R = () => failed,
  startFailure: (e: unknown) => R = () => failed,
): Promise<R> {
  let db = await openOfflineDB()
  if (!db) return unavailable()
  for (let attempt = 0; ; attempt++) {
    let tx: IDBTransaction
    try {
      tx = db.transaction(stores, mode)
    } catch (e) {
      if (!isConnectionLoss(e)) return startFailure(e)
      forgetConnection(db)
      if (attempt > 0) return startFailure(e)
      db = await openOfflineDB()
      if (!db) return unavailable() // the reopen found no database: the same answer as a first open that finds none
      continue
    }
    return new Promise<R>((resolve) => {
      try {
        run(tx, resolve)
      } catch {
        resolve(failed)
      }
    })
  }
}

function hasIDB(): boolean {
  // try/catch, not just a typeof: this file's header promises it NEVER throws
  // to callers, and `typeof indexedDB` alone cannot deliver that. A typeof on
  // a global performs a Get, and on an origin with site data blocked the Get is
  // what throws — exactly the trap lib/safe-storage.ts documents for
  // localStorage, which took the whole app to global-error in #1168. Chrome is
  // not currently believed to throw on THIS property (unverified — a headless
  // reproduction of its content-setting could not be built), so this closes a
  // gap between what the file guarantees and what it enforces rather than a
  // crash observed in the field. It costs nothing either way.
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null
  } catch {
    return false
  }
}

/**
 * Memoized open; onupgradeneeded creates the 4 stores + indexes (additive only).
 *
 * What is memoised: the open IN FLIGHT (concurrent callers share one attempt, whatever its outcome) and a
 * SUCCESSFUL connection. A failed open (a throw, a request error) is answered to the callers that were
 * already waiting on it and then forgotten, so the next call tries again (#1954): a reopen that failed once
 * (the backing store in trouble, a VersionError after another tab upgraded) must not leave the tab without
 * storage until reload. One attempt per call, no timer and no loop here; callers that poll decide their own pace.
 * A BLOCKED open is the exception: it answers null at once but stays memoised until its request settles, because
 * open requests for one database are processed in order and a second `indexedDB.open` would queue behind it and
 * never settle, hanging every helper. A late success is adopted as the connection; a late error is forgotten.
 */
export function openOfflineDB(): Promise<IDBDatabase | null> {
  if (!hasIDB()) return Promise.resolve(null)
  if (dbPromise) return dbPromise
  let blocked = false // reported blocked (resolved null) while the request is still pending: it may yet succeed or fail
  const attempt: Promise<IDBDatabase | null> = new Promise<IDBDatabase | null>((resolve) => {
    let req: IDBOpenDBRequest
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION)
    } catch {
      resolve(null)
      return
    }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('queue')) {
        db.createObjectStore('queue', { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains('detachments')) {
        const s = db.createObjectStore('detachments', { keyPath: 'id' })
        s.createIndex('by_name', 'name_lc', { unique: false })
      }
      if (!db.objectStoreNames.contains('employees')) {
        const s = db.createObjectStore('employees', { keyPath: 'id' })
        s.createIndex('by_name', 'name_lc', { unique: false })
        s.createIndex('by_code', 'guard_code', { unique: false })
        s.createIndex('by_detachment', 'detachment_id', { unique: false })
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' })
      }
    }
    req.onsuccess = () => {
      const db = req.result
      if (blocked) {
        // Granted after it was reported blocked (the other tab let go). Adopt it: a second indexedDB.open would
        // queue behind this request anyway. If it is no longer the memoised attempt (a test reset), nothing
        // tracks it, so close it rather than let it hold back another tab's upgrade.
        if (dbPromise !== attempt) {
          try { db.close() } catch { /* already closed */ }
          return
        }
        dbPromise = Promise.resolve(db)
      }
      openDb = db
      everConnected = true
      db.onclose = () => forgetConnection(db) // the browser closed it abnormally: reopen on the next call
      db.onversionchange = () => forgetConnection(db) // another tab is upgrading the database: close so it is not blocked, reopen on the next call
      resolve(db)
    }
    req.onerror = () => {
      resolve(null)
      if (blocked && dbPromise === attempt) dbPromise = null // a blocked open that finally fails: forget it
    }
    req.onblocked = () => {
      // another tab holds an older DB version open — degrade to safe no-op rather than hang. The attempt stays
      // memoised (as null) until its request settles: open requests are processed in order, so a second
      // indexedDB.open would queue behind this one and never settle while the block lasts, hanging every helper.
      blocked = true
      resolve(null)
    }
  })
  dbPromise = attempt
  // Registered before any caller can await `attempt`, so it runs before them: a failed open is forgotten (only if it
  // is still the memoised one; forgetConnection or a reset may already have replaced it) by the time they continue.
  // A blocked attempt is the exception: it stays until its request settles (onsuccess adopts it, onerror forgets it).
  void attempt.then((db) => { if (!db && !blocked && dbPromise === attempt) dbPromise = null })
  return attempt
}

/** Test-only: drop the memoized open so a fresh fake-indexeddb is picked up. */
export function _resetOfflineDBForTests(): void {
  dbPromise = null
  openDb = null
  everConnected = false
}

export function idbGet<T>(store: OfflineStore, key: IDBValidKey): Promise<T | undefined> {
  return withTx<T | undefined>(store, 'readonly', (tx, resolve) => {
    const req = tx.objectStore(store).get(key)
    req.onsuccess = () => resolve(req.result as T | undefined)
    req.onerror = () => resolve(undefined)
    tx.onabort = () => resolve(undefined)
  }, undefined)
}

export function idbGetAll<T>(store: OfflineStore): Promise<T[]> {
  return withTx<T[]>(store, 'readonly', (tx, resolve) => {
    const req = tx.objectStore(store).getAll()
    req.onsuccess = () => resolve((req.result ?? []) as T[])
    req.onerror = () => resolve([])
    tx.onabort = () => resolve([])
  }, [])
}

/**
 * Like idbGetAll, but a failed read is told apart from an empty store. idbGetAll answers [] on a request
 * error, an aborted transaction or a throw, so a caller deciding something from "no rows" (forget the
 * throttle, cancel a scheduled re-check) cannot tell a bad read from a genuinely empty queue.
 * `unavailable`: the database could not be opened (blocked storage, or one failed reopen: a failed open is not
 * remembered, so the next call tries again); false: it opened but this read failed. Either way worth looking again later.
 */
export function idbGetAllChecked<T>(store: OfflineStore): Promise<{ ok: true; rows: T[] } | { ok: false; unavailable: boolean }> {
  type Result = { ok: true; rows: T[] } | { ok: false; unavailable: boolean }
  return withTx<Result>(store, 'readonly', (tx, resolve) => {
    let rows: T[] | null = null
    const req = tx.objectStore(store).getAll()
    req.onsuccess = () => { rows = (req.result ?? []) as T[] }
    tx.oncomplete = () => resolve(rows ? { ok: true, rows } : { ok: false, unavailable: false })
    req.onerror = () => resolve({ ok: false, unavailable: false })
    tx.onerror = () => resolve({ ok: false, unavailable: false })
    tx.onabort = () => resolve({ ok: false, unavailable: false })
  }, { ok: false, unavailable: false }, () => ({ ok: false, unavailable: true }))
}

/**
 * How one write ended, told by the write itself so a caller never has to infer it from a later open probe (#1962):
 *  - `committed`: the transaction completed.
 *  - `unavailable`: there was no database to write to (blocked storage, or the one reopen of a dead connection
 *    found none). Nothing was attempted. `hadConnection`: a database had been open earlier in this tab load, so
 *    the open that found none is a transient fault (a retry can succeed), not site data that is blocked.
 *  - `failed`: there was a database and the write did not land. `reason`: `quota` (QuotaExceededError, from the
 *    start or from the abort), `connection` (the connection was dead and stayed dead through the one reopen and
 *    retry: the write never started, which is not a space problem), `other` (any other abort, request error or throw).
 */
export type WriteOutcome =
  | { status: 'committed' }
  | { status: 'failed'; reason: 'quota' | 'connection' | 'other' }
  | { status: 'unavailable'; hadConnection: boolean }

function errorName(e: unknown): string | undefined {
  const name = (e as { name?: unknown } | null)?.name
  return typeof name === 'string' ? name : undefined
}

function failedReason(e: unknown): 'quota' | 'connection' | 'other' {
  if (errorName(e) === 'QuotaExceededError') return 'quota'
  return isConnectionLoss(e) ? 'connection' : 'other'
}

/** A readwrite transaction whose only job is one write; says how it ended. */
function writeTxOutcome(store: OfflineStore, write: (os: IDBObjectStore) => void): Promise<WriteOutcome> {
  return withTx<WriteOutcome>(store, 'readwrite', (tx, resolve) => {
    write(tx.objectStore(store))
    // An aborted transaction carries its cause on tx.error; a request error bubbles to tx.onerror with the cause on the request.
    const fail = (ev: Event) => {
      const cause = tx.error ?? (ev.target as IDBRequest | null)?.error
      resolve({ status: 'failed', reason: errorName(cause) === 'QuotaExceededError' ? 'quota' : 'other' })
    }
    tx.oncomplete = () => resolve({ status: 'committed' })
    tx.onerror = fail
    tx.onabort = fail
  }, { status: 'failed', reason: 'other' }, () => ({ status: 'unavailable', hadConnection: everConnected }), (e) => ({ status: 'failed', reason: failedReason(e) }))
}

async function writeTx(store: OfflineStore, write: (os: IDBObjectStore) => void): Promise<boolean> {
  return (await writeTxOutcome(store, write)).status === 'committed'
}

export function idbPut(store: OfflineStore, value: unknown): Promise<boolean> {
  return writeTx(store, (os) => { os.put(value as any) })
}

/** idbPut, telling a write that failed from one that had no database to go to, and why (see WriteOutcome). */
export function idbPutChecked(store: OfflineStore, value: unknown): Promise<WriteOutcome> {
  return writeTxOutcome(store, (os) => { os.put(value as any) })
}

export function idbBulkPut(store: OfflineStore, values: unknown[]): Promise<boolean> {
  return writeTx(store, (os) => { for (const v of values) os.put(v as any) })
}

export function idbDelete(store: OfflineStore, key: IDBValidKey): Promise<boolean> {
  return writeTx(store, (os) => { os.delete(key) })
}

export function idbClear(store: OfflineStore): Promise<boolean> {
  return writeTx(store, (os) => { os.clear() })
}

/**
 * One readwrite transaction on `meta`, for commits that must land together (a
 * seed's data row plus its `seed:<resource>` cursor, `dataOwner`, …).
 *
 * `work` runs synchronously inside the transaction and may chain request callbacks
 * (read, then write). The value it passes to `done` is the result, delivered only
 * when the transaction COMPLETES. Resolves `undefined`, never throws, when IndexedDB
 * is unavailable, when `work` throws (the transaction is aborted), when the
 * transaction aborts or errors, or when `done` was never called. `undefined` always
 * means the commit has NOT happened, so callers treat it as "not applied".
 */
export function idbMetaTransaction<T>(
  work: (store: IDBObjectStore, done: (result: T) => void) => void,
): Promise<T | undefined> {
  return idbTransaction<T>(['meta'], (tx, done) => work(tx.objectStore('meta'), done))
}

/**
 * One transaction across several stores (readwrite by default), for commits that must land together
 * (the employee roster rows AND their owner stamp) and, with `mode = 'readonly'`, for reads that must
 * see one snapshot of several stores (the rows AND the stamp naming their owner). Same contract as `idbMetaTransaction`:
 * `work` runs synchronously inside the transaction; the value it passes to `done` is the
 * result, delivered only when the transaction COMPLETES; `undefined` always means the
 * commit has NOT happened (IndexedDB unavailable, `work` threw, abort/error, or `done`
 * never called) and nothing it wrote is visible.
 */
export function idbTransaction<T>(
  stores: OfflineStore[],
  work: (tx: IDBTransaction, done: (result: T) => void) => void,
  mode: IDBTransactionMode = 'readwrite',
): Promise<T | undefined> {
  return withTx<T | undefined>(stores, mode, (tx, resolve) => {
    let result: T | undefined
    tx.oncomplete = () => resolve(result)
    tx.onerror = () => resolve(undefined)
    tx.onabort = () => resolve(undefined)
    try {
      work(tx, (r) => {
        result = r
      })
    } catch {
      try {
        tx.abort()
      } catch {
        /* already finished */
      }
      resolve(undefined)
    }
  }, undefined)
}

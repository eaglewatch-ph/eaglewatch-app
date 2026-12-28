// lib/offline/picker-cache.ts
// Seed orchestration for the offline picker cache (spec §7.1). Pulls the
// detachment slice (wholesale) + the scoped employee slice via the browser-anon
// readers and writes them into the IDB stores, with a 30-min throttle keyed off
// the `meta` store. Best-effort: never throws to the caller (the seeder).
//
// refreshPickerCache is the public entry the PickerCacheSeeder calls:
//   - on mount when online   → { force: false } (respect the throttle)
//   - on every `online` event → { force: true }  (always refresh on reconnect)

import { idbBulkPut, idbClear, idbGet, idbGetAllChecked, idbPut, idbTransaction } from '@/lib/offline/idb'
import { fetchDetachmentsForCache, fetchEmployeesForCache } from '@/lib/offline/seed-readers'
import { fetchOfflineIdentity, fetchPickerSeedScope } from '@/lib/offline/seed-fetch'
import { getCachedIdentity, IDENTITY_SYNCED_META_KEY, type CachedIdentity } from '@/lib/offline/identity'
import { localSessionUser } from '@/lib/offline/local-session'
import { isAdminRole } from '@/lib/roles'
import { runOrderedSeed } from '@/lib/offline/ordered-seed'
import { isSignedOutLatched } from '@/lib/offline/notices'
import { EMPLOYEES_OWNER_META_KEY, EMPLOYEES_SYNCED_META_KEY } from '@/lib/offline/employees-owner'

export const PICKER_CACHE_THROTTLE_MS = 30 * 60 * 1000

const META_DETACHMENTS = 'detachmentsSyncedAt'
const META_EMPLOYEES = EMPLOYEES_SYNCED_META_KEY
const META_IDENTITY = IDENTITY_SYNCED_META_KEY

async function readSyncedAt(key: string): Promise<number> {
  const row = await idbGet<{ key: string; value: number }>('meta', key)
  return row?.value ?? 0
}

async function writeSyncedAt(key: string, ts: number): Promise<void> {
  await idbPut('meta', { key, value: ts })
}

export async function seedDetachmentCache(opts: { force?: boolean } = {}): Promise<void> {
  const now = Date.now()
  if (!opts.force && now - (await readSyncedAt(META_DETACHMENTS)) < PICKER_CACHE_THROTTLE_MS) return
  const rows = await fetchDetachmentsForCache()
  if (rows.length === 0) return // failed/empty fetch — keep a prior good cache, don't stamp
  await idbClear('detachments')
  await idbBulkPut('detachments', rows)
  await writeSyncedAt(META_DETACHMENTS, now)
}

/**
 * `opts.owner` is the user the caller captured BEFORE it asked the server which detachments
 * to seed (refreshPickerCache does). Without it the user is read at entry. Either way the
 * roster is stamped for that user and never for whoever is signed in when the write happens
 * (Fable F3b): after the last fetch the cookie is re-read and a different user, a sign-out
 * latch or `unknown` drops everything.
 */
export async function seedEmployeeCache(
  detachmentIds: string[],
  opts: { force?: boolean; owner?: string } = {},
): Promise<void> {
  if (detachmentIds.length === 0) return
  const start = localSessionUser()
  const u0 = opts.owner ?? (start.kind === 'user' ? start.id : null)
  if (!u0 || start.kind !== 'user' || start.id !== u0 || isSignedOutLatched(start)) return
  const now = Date.now()
  // The throttle protects only the owner of the stored roster: someone else's is replaced at once, and so is
  // one saved without `is_placeholder` (the placeholder-excluding search offers none of those rows).
  const stamped = await idbGet<{ value: string }>('meta', EMPLOYEES_OWNER_META_KEY)
  if (!opts.force && stamped?.value === u0 && now - (await readSyncedAt(META_EMPLOYEES)) < PICKER_CACHE_THROTTLE_MS) {
    const saved = await idbGetAllChecked<{ is_placeholder?: boolean }>('employees') // a failed read refreshes too
    if (saved.ok && saved.rows.every((r) => r.is_placeholder !== undefined)) return
  }
  const rows = await fetchEmployeesForCache(detachmentIds)
  if (rows.length === 0) return // failed/empty fetch — keep prior cache, don't stamp
  const end = localSessionUser()
  if (end.kind !== 'user' || end.id !== u0 || isSignedOutLatched(end)) return
  // ONE readwrite transaction over employees + meta: clear, rows and owner stamp land together or
  // not at all, so two tabs seeding different accounts can never interleave into a mixed roster.
  // The cookie and the sign-out latch are re-read INSIDE it, synchronously, right before the
  // writes (same shape as the ordered-seed commit): no await sits between the read and the puts.
  // A refused or failed commit changes nothing (the prior roster and stamp stay), so the result is not needed.
  await idbTransaction<true>(['employees', 'meta'], (tx, done) => {
    const atCommit = localSessionUser()
    if (atCommit.kind !== 'user' || atCommit.id !== u0 || isSignedOutLatched(atCommit)) return
    const employees = tx.objectStore('employees')
    employees.clear()
    for (const row of rows) employees.put(row)
    const meta = tx.objectStore('meta')
    meta.put({ key: EMPLOYEES_OWNER_META_KEY, value: u0 })
    meta.put({ key: META_EMPLOYEES, value: now })
    done(true)
  })
}

const isScopeUnknown = (identity: CachedIdentity): boolean =>
  identity.assignedDetachments === null && identity.roles.includes('supervisor') && !isAdminRole(identity.roles)

export async function seedIdentityCache(opts: { force?: boolean } = {}): Promise<void> {
  const session = localSessionUser()
  if (session.kind !== 'user') return // unknown / signed-out: nothing to seed, and no fetch
  const now = Date.now()
  // The throttle protects only the user the record belongs to: a record stamped for
  // someone else must be replaced at once, not after 30 minutes (F2).
  const cached = await getCachedIdentity()
  const sameOwner = cached?.userId === session.id
  if (!opts.force && sameOwner && now - (await readSyncedAt(META_IDENTITY)) < PICKER_CACHE_THROTTLE_MS) return
  let scopeUnknown = false
  const result = await runOrderedSeed<CachedIdentity>('identity', {
    fetch: async (signal) => {
      const identity = await fetchOfflineIdentity(signal)
      if (!identity) throw new Error('no identity') // logged out / no auth: keep any prior cache, don't stamp
      scopeUnknown = isScopeUnknown(identity)
      return { status: 200, payload: identity }
    },
    // A non-admin supervisor with assignedDetachments null: the roles are confirmed but the scope read failed (offline-identity.ts, #2196).
    // The merge runs inside the ordered commit, on the row stored there (another tab or request may have stored a good list meanwhile):
    // the same user's non-admin supervisor list is carried into the fresh answer (fresh roles, profile and hours still apply); any other
    // cache (an admin one: null = every detachment) must not outlive it, so the answer replaces it as is. The same transaction drops the
    // throttle stamp, so a scope-unknown answer never looks fresh and the next mount asks again.
    merge: (fresh, stored) => {
      if (!isScopeUnknown(fresh)) return { payload: fresh }
      const prior = stored as Partial<CachedIdentity> | undefined
      const keep =
        prior?.userId === fresh.userId && prior.assignedDetachments && prior.roles && !isAdminRole(prior.roles)
          ? { ...fresh, assignedDetachments: prior.assignedDetachments }
          : fresh
      return { payload: keep, deleteMetaKeys: [META_IDENTITY] }
    },
  })
  if (result === 'applied' && !scopeUnknown) await writeSyncedAt(META_IDENTITY, now)
}

export async function refreshPickerCache(opts: { force?: boolean } = {}): Promise<void> {
  try {
    await seedIdentityCache(opts)
    await seedDetachmentCache(opts)
    // U0 is captured BEFORE the scope request: the answer describes that user's scope.
    const before = localSessionUser()
    const scope = await fetchPickerSeedScope()
    if (scope.canSeedEmployees && before.kind === 'user') {
      await seedEmployeeCache(scope.accessibleDetachmentIds, { ...opts, owner: before.id })
    }
  } catch {
    // best-effort cache — swallow (offline pickers just won't have fresh data)
  }
}

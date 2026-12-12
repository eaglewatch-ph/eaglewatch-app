// lib/offline/identity.ts
//
// The logged-in user's identity, cached in IndexedDB so the cold-open forms can
// hydrate the user's defaults (assigned detachment, shift, etc.) while OFFLINE.
// Seeded online by refreshPickerCache (picker-cache.ts) via getOfflineIdentity.
// The `meta` store keyPath is 'key'; we store one record under IDENTITY_META_KEY.
import { idbGet, idbPut } from './idb'
import { localSessionUser } from './local-session'
import { readAdmittedRecord, registerOfflineResource } from './ordered-seed'

export const IDENTITY_META_KEY = 'identity'
/** Throttle stamp written by the picker-cache seeder; cleared with the identity record. */
export const IDENTITY_SYNCED_META_KEY = 'identitySyncedAt'

// `clearOfflineUserData` (Task 11) clears every registered resource record.
registerOfflineResource(IDENTITY_META_KEY)

export interface CachedIdentity {
  userId: string
  employeeId: string | null
  employeeType: 'guard' | 'sa' | null
  fullName: string | null
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string | null
  shift: string | null
  roles: string[]
  /** Per-detachment IDOF baselines, keyed by detachment id. Replaces the
   *  pre-2026-07-28 single scalar, which applied the guard's HOME store's
   *  hours to every store they might file at (defect D3). A cache written by
   *  an older build deserialises as a number; `readPrescribedMap` treats that
   *  as "unknown" rather than trusting it. */
  prescribedHours: Record<string, { prescribed_ds: number | null; prescribed_ns: number | null }> | null
  /** Supervisor's assigned detachments (id + name), for the offline cold-open
   *  picker (PR3). null = not a supervisor, or admin (hub falls back to the
   *  full cached detachments store). Mirrors requireSupervisorOrAdmin's gate. */
  assignedDetachments: { id: string; name: string }[] | null
  /** Where-to-report logistics, cached so the /offline page can show them.
   *  Populated only for guards (Phase 5 offline resilience). */
  whereToReport?: {
    address: string | null
    mapHref: string | null
    supervisorName: string | null
    supervisorPhone: string | null
    detachmentPhone: string | null
  } | null
  /** Last-known current duty streak (days), for the offline status line.
   *  Populated only for guards (Phase 5 offline resilience). */
  dutyStreak?: number | null
  /** SA's assigned stores, cached so the /offline page can show their scope.
   *  Populated only for SAs (Phase 6 offline resilience). */
  saScope?: {
    clients: string[]                                       // bucketed labels, e.g. ['McDonalds','Other']
    stores: { id: string; name: string; client: string }[] // client = bucketed label
  } | null
  /** The online "Confirm Arrival" entry applies to this account (ARRIVAL_SOUNDOFF_ENABLED on AND a
   *  guard or admin — the sidebar's rule). Computed server-side because the precached hub cannot read
   *  the env switch. Absent on an identity cached by an older build: read as false. */
  arrivalAvailable?: boolean
  seededAt: number
}

export interface IdentityInput {
  userId: string
  roles: string[]
  employee: {
    id: string
    employee_type: string | null
    detachment_id: string | null
    shift: string | null
    guard_code: string | null
    full_name: string | null
    detachment_name: string | null
  } | null
  prescribedHours: CachedIdentity['prescribedHours']
  assignedDetachments?: { id: string; name: string }[] | null
  whereToReport?: CachedIdentity['whereToReport']
  dutyStreak?: number | null
  saScope?: CachedIdentity['saScope']
  arrivalAvailable?: boolean
}

/** Pure mapper — DB rows → CachedIdentity. Unit-tested; no IO. */
export function toCachedIdentity(input: IdentityInput): CachedIdentity {
  const emp = input.employee
  const employeeType =
    emp?.employee_type === 'guard' || emp?.employee_type === 'sa' ? emp.employee_type : null
  return {
    userId: input.userId,
    employeeId: emp?.id ?? null,
    employeeType,
    fullName: emp?.full_name ?? null,
    guardCode: emp?.guard_code ?? null,
    detachmentId: emp?.detachment_id ?? null,
    detachmentName: emp?.detachment_name ?? null,
    shift: emp?.shift ?? null,
    roles: input.roles,
    prescribedHours: input.prescribedHours,
    assignedDetachments: input.assignedDetachments ?? null,
    whereToReport: input.whereToReport ?? null,
    dutyStreak: input.dutyStreak ?? null,
    saScope: input.saScope ?? null,
    arrivalAvailable: input.arrivalAvailable === true,
    seededAt: Date.now(),
  }
}

export async function getCachedIdentity(): Promise<CachedIdentity | null> {
  const row = await idbGet<{ key: string; value: CachedIdentity }>('meta', IDENTITY_META_KEY)
  return row?.value ?? null
}

/**
 * The cached identity, but only for the user the session cookie names RIGHT NOW (A0).
 * On a shared phone the record can be the previous user's: anything that applies the
 * identity to a form or a card reads it through here, never through `getCachedIdentity`.
 * The cookie is read after the IDB read, so a swap during the read still closes it.
 */
export async function getAdmittedIdentity(): Promise<CachedIdentity | null> {
  const record = await readAdmittedRecord<CachedIdentity>(IDENTITY_META_KEY)
  const identity = record?.value ?? null
  if (!identity) return null
  const session = localSessionUser()
  return session.kind === 'user' && session.id === identity.userId ? identity : null
}

export async function putCachedIdentity(identity: CachedIdentity): Promise<void> {
  const ok = await idbPut('meta', { key: IDENTITY_META_KEY, value: identity })
  if (!ok) console.warn('[offline] putCachedIdentity: IDB write failed — identity will not be cached')
}

/** Old caches hold a bare number here. Anything that is not the map shape is
 *  discarded — a stale scalar is exactly the bug this field was changed to fix. */
export function readPrescribedMap(
  v: CachedIdentity['prescribedHours'] | number | null | undefined,
): CachedIdentity['prescribedHours'] {
  return v && typeof v === 'object' ? v : null
}

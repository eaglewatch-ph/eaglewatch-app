// lib/offline/guide-store.ts
// The phone's saved copy of the Guard Guide (#2428): one per-user record, `meta.guide`, refreshed through the ordered-seed
// protocol and admitted only through `savedGuideFor`.
//
// Every server answer (200 content, 304 renew, 403/404/410 denial) is committed through `runOrderedSeed('guide', ...)` with
// `fence` and `onDenied`, so a late answer can never overwrite a newer user's or a newer decision's state, and a denial deletes
// the row and its check stamp in one ordered transaction (nothing is written on an empty phone).
//
// The two 401s of GET /api/offline/guard-guide (see its header) are NOT ordered denials and delete nothing:
//   - {"error":"signed-out"}: the request carried no auth cookie. The cookie read already closes admission (A0).
//   - {"error":"session-lost","sessionId":<id>}: the auth service confirmed THAT session gone, but the cookie still names the
//     owner (nothing clears it). So this module (a) remembers that session in memory, (b) records a DURABLE per-session denial in
//     safe-storage that survives a reload and an offline reopen (when storage refuses it, the owner's saved row is deleted instead,
//     so a reload cannot admit it again), (c) tells the other tabs, and (d) refuses admission while the cookie's current session id
//     is a recorded lost one; a different session id (even the same user) is unaffected. It closes ONLY the guide: no sign-out
//     latch is applied, because a background guide check must not close the other offline gates (a report form being typed, the queue).
// Admission also refuses when the cookie's session id is unreadable (e.g. this app's impersonation tokens carry no session_id).
// No logging here at all (h14).

import { GUARD_GUIDE_PATH, GUIDE_OFFLINE_ROUTE } from '@/lib/guard-guide/paths'
import { GUIDE_OFFLINE_SCHEMA, type GuideOfflinePayload } from '@/lib/guard-guide/version'
import { GUIDE_CHECKED_KEY, GUIDE_RESOURCE } from '@/lib/offline/constants'
import { idbGet, idbMetaTransaction } from '@/lib/offline/idb'
import { localSessionUser } from '@/lib/offline/local-session'
import { isSignedOutLatched, sendNotice } from '@/lib/offline/notices'
import {
  readAdmittedRecord,
  readCursor,
  runOrderedSeed,
  seedCursorKey,
  type SeedAnswer,
  type SeedResult,
} from '@/lib/offline/ordered-seed'
import { localSessionId } from '@/lib/offline/session-cookie'
import { readStorage, writeStorage } from '@/lib/safe-storage'

export { GUIDE_CHECKED_KEY, GUIDE_RESOURCE }

export const GUIDE_URL = GUIDE_OFFLINE_ROUTE
export const GUIDE_MAX_AGE_MS = 30 * 24 * 3600 * 1000
export const GUIDE_MAX_FUTURE_MS = 5 * 60 * 1000

export type GuideRecord = GuideOfflinePayload & { savedAt: number }

export type SavedGuide =
  | { state: 'valid'; record: GuideRecord; etag: string; checkedAt: number; expiresAt: number }
  | { state: 'too-old' }
  | { state: 'none' }

const NONE: SavedGuide = { state: 'none' }

// ── Durable per-session denial (a confirmed `session-lost` 401) ─────────────────────────────
const lostKey = (sessionId: string): string => `ew-guide-session-lost:${sessionId}`
const lostMemory = new Set<string>() // the write may be refused (storage blocked): this tab still remembers

/** Was this auth session confirmed lost by the server? Memory first, then safe-storage (survives a reload / offline reopen). */
export function isGuideSessionLost(sessionId: string): boolean {
  return lostMemory.has(sessionId) || readStorage(lostKey(sessionId)) !== null
}

/** Test seam: forget this tab's memory of lost sessions. */
export function resetGuideLostSessionsForTests(): void {
  lostMemory.clear()
}

async function recordLostSession(sessionId: string, now: number): Promise<void> {
  lostMemory.add(sessionId)
  const stamp = String(now)
  // Storage refused the denial (quota, blocked): nothing durable would stop a reload or another tab admitting the row again, so
  // the owner's row is deleted instead (a copy of another user's is never touched).
  const durable = writeStorage(lostKey(sessionId), stamp) && readStorage(lostKey(sessionId)) === stamp
  if (!durable) {
    // One transaction: the cookie (user AND session id) is re-read synchronously, so a late answer for a session the cookie no
    // longer names (another sign-in, another user) deletes nothing. The cursor moves past every seq issued so far, like
    // revokeOfflineResource, so an older in-flight 200 cannot recreate the row. `undefined` is an abort: retried once, a second
    // abort is the same tolerated double-store failure as there.
    const attempt = () =>
      idbMetaTransaction<boolean>((store, done) => {
        const cursorReq = store.get(seedCursorKey(GUIDE_RESOURCE))
        const rowReq = store.get(GUIDE_RESOURCE)
        rowReq.onsuccess = () => {
          const saved = rowReq.result as { value?: { userId?: unknown } } | undefined
          const owner = localSessionUser()
          if (owner.kind !== 'user' || localSessionId() !== sessionId) return done(false)
          const cursor = readCursor(cursorReq.result)
          // The cursor moves even on an empty phone (no row yet): a first-time 200 still in flight must not land after this.
          if (saved?.value?.userId === owner.id) {
            store.delete(GUIDE_RESOURCE)
            store.delete(GUIDE_CHECKED_KEY)
          }
          store.put({
            key: seedCursorKey(GUIDE_RESOURCE),
            value: { nextSeq: cursor.nextSeq + 1, appliedSeq: cursor.nextSeq, revision: cursor.revision + 1 },
          })
          done(true)
        }
      })
    if ((await attempt()) === undefined) await attempt()
  }
  // Other tabs re-read after the delete (or the durable record) is in place; this tab closes through lostMemory.
  sendNotice({ kind: 'deny', resource: GUIDE_RESOURCE, etag: 'session-lost' })
}

// ── Admission ───────────────────────────────────────────────────────────────────────────
type StampRow = { key: string; value?: { userId?: unknown; etag?: unknown; checkedAt?: unknown } }

function isSectionShape(section: unknown): boolean {
  if (typeof section !== 'object' || section === null) return false
  const s = section as { id?: unknown; title?: unknown; blocks?: unknown }
  return typeof s.id === 'string' && typeof s.title === 'string' && Array.isArray(s.blocks) && s.blocks.every(isBlockShape)
}

/** #3090: every block is an object with a string `type` (the topic list's search text reads each one). */
function isBlockShape(block: unknown): boolean {
  return typeof block === 'object' && block !== null && typeof (block as { type?: unknown }).type === 'string'
}

/** The fields the reader dereferences, checked on a 200 body before it replaces a good row AND on every stored row. */
function hasGuideShape(value: Partial<GuideOfflinePayload>): value is GuideOfflinePayload {
  const viewer = value.viewer as Partial<GuideOfflinePayload['viewer']> | null | undefined
  return (
    value.schema === GUIDE_OFFLINE_SCHEMA &&
    typeof value.userId === 'string' &&
    Array.isArray(value.sections) &&
    value.sections.every(isSectionShape) &&
    Array.isArray(value.directory) &&
    typeof value.profile === 'object' &&
    value.profile !== null &&
    typeof viewer === 'object' &&
    viewer !== null &&
    Array.isArray(viewer.roles)
  )
}

function isRecordShape(value: Partial<GuideRecord>): value is GuideRecord {
  return typeof value.savedAt === 'number' && Number.isFinite(value.savedAt) && hasGuideShape(value)
}

/**
 * The single read path for the saved copy. `none` for anything not provably this user's, this session's and well-formed;
 * `too-old` past 30 days since the last server check (OD2); never throws.
 */
export async function savedGuideFor(now: number): Promise<SavedGuide> {
  try {
    const admitted = await readAdmittedRecord<Partial<GuideRecord>>(GUIDE_RESOURCE)
    if (!admitted || typeof admitted.etag !== 'string' || !isRecordShape(admitted.value)) return NONE
    const record = admitted.value
    const stamp = await idbGet<StampRow>('meta', GUIDE_CHECKED_KEY)
    // The cookie and the session are read AFTER all awaits (A0).
    const session = localSessionUser()
    if (session.kind !== 'user' || session.id !== record.userId || isSignedOutLatched(session)) return NONE
    const sessionId = localSessionId()
    if (sessionId === null || isGuideSessionLost(sessionId)) return NONE
    const stamped = stamp?.value
    const stampCounts =
      stamped?.userId === record.userId &&
      stamped.etag === admitted.etag &&
      typeof stamped.checkedAt === 'number' &&
      Number.isFinite(stamped.checkedAt)
    // A counting stamp is written after the row's commit for that etag, so it alone is the last check (a future savedAt from a
    // fast phone clock must not outlive a later successful check once the clock is corrected).
    const checkedAt = stampCounts ? (stamped.checkedAt as number) : record.savedAt
    if (now - checkedAt > GUIDE_MAX_AGE_MS || checkedAt - now > GUIDE_MAX_FUTURE_MS) return { state: 'too-old' }
    return { state: 'valid', record, etag: admitted.etag, checkedAt, expiresAt: checkedAt + GUIDE_MAX_AGE_MS + 1 }
  } catch {
    return NONE
  }
}

// ── Refresh ─────────────────────────────────────────────────────────────────────────────
/** Thrown inside the fetch for an answer that must commit nothing (a 401, a malformed or non-definitive answer). */
class NoCommit extends Error {}

type GuideSeedPayload = GuideOfflinePayload & { savedAt?: number }

function parseJson(res: Response): Promise<unknown> {
  return res.json().then(
    (v: unknown) => v,
    () => null,
  )
}

/**
 * Ask the server about the saved copy and commit its answer through the ordered seed. `answered` is true for a definitive
 * server answer (200, 304, 403, 404, 410 and a recognised 401): the reader's proof of connectivity (`navigator.onLine` is not
 * trusted). 5xx, 429, a redirect, a network failure, a timeout, a malformed body are `false`.
 */
export async function refreshGuide(): Promise<{ result: SeedResult; answered: boolean }> {
  let answered = false
  let validatedEtag: string | undefined
  const first = localSessionUser()
  const u0 = first.kind === 'user' ? first.id : null

  const result = await runOrderedSeed<GuideSeedPayload>(GUIDE_RESOURCE, {
    fence: true,
    onDenied: { deleteMetaKeys: [GUIDE_CHECKED_KEY] },
    fetch: async (signal, storedEtag): Promise<SeedAnswer<GuideSeedPayload>> => {
      const res = await fetch(GUIDE_URL, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
        ...(storedEtag ? { headers: { 'If-None-Match': storedEtag } } : {}),
      })
      if (res.redirected) throw new NoCommit() // a login page is not an answer
      switch (res.status) {
        case 304:
          answered = true
          validatedEtag = storedEtag
          return { status: 304 }
        case 403:
        case 404:
        case 410:
          answered = true
          return { status: 'denied' }
        case 401: {
          const body = await parseJson(res)
          const error = typeof body === 'object' && body !== null ? (body as { error?: unknown }).error : undefined
          if (error === 'signed-out') {
            answered = true // no cookie: admission is already closed by the cookie read, nothing to delete
          } else if (error === 'session-lost') {
            const sessionId = (body as { sessionId?: unknown }).sessionId
            if (typeof sessionId === 'string' && sessionId !== '') {
              answered = true
              await recordLostSession(sessionId, Date.now())
            }
          }
          throw new NoCommit() // never an ordered denial: the row is not deleted on a 401
        }
        case 200: {
          const body = (await parseJson(res)) as Partial<GuideOfflinePayload> | null
          const etag = res.headers.get('etag')
          if (!body || !hasGuideShape(body) || !etag) throw new NoCommit()
          answered = true
          validatedEtag = etag
          return { status: 200, payload: body, etag }
        }
        default:
          throw new NoCommit() // 5xx, 429, anything else: keep the copy, not an answer
      }
    },
    merge: (fresh) => ({ payload: { ...fresh, savedAt: Date.now() } }),
  })

  if ((result === 'applied' || result === 'renewed') && u0 !== null && validatedEtag !== undefined) {
    // The 30-day clock did not move (the stamp transaction aborted, or refused a changed cookie/row): not a renewal, so the
    // seeder's one retry after 5 s makes it again.
    if (!(await writeCheckStamp(u0, validatedEtag))) return { result: 'failed', answered }
  }
  return { result, answered }
}

/**
 * The 30-day clock for a copy the server just confirmed. ONE transaction whose callback synchronously requires the row to still
 * be this user's with the etag this request validated, the cookie to still name them and the tab not latched: a clear, a sign-out
 * or a newer answer in between leaves no stamp behind.
 */
async function writeCheckStamp(userId: string, etag: string): Promise<boolean> {
  const committed = await idbMetaTransaction<true>((store, done) => {
    const rowReq = store.get(GUIDE_RESOURCE)
    rowReq.onsuccess = () => {
      const row = rowReq.result as { value?: { userId?: unknown }; etag?: unknown } | undefined
      const session = localSessionUser()
      if (!row || row.value?.userId !== userId || row.etag !== etag) return
      if (session.kind !== 'user' || session.id !== userId || isSignedOutLatched(session)) return
      store.put({ key: GUIDE_CHECKED_KEY, value: { userId, etag, checkedAt: Date.now() } })
      done(true)
    }
  })
  return committed === true
}

// ── Where in the guide the URL points ───────────────────────────────────────────────────
export type GuideTarget = { kind: 'home' } | { kind: 'section'; id: string }

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** `#topics` / `#for-supervisors` and a bare guide URL are the home; any other hash, else the path segment, is a section id. */
export function parseGuideTarget(pathname: string, hash: string): GuideTarget {
  const fromHash = safeDecode(hash.startsWith('#') ? hash.slice(1) : hash)
  if (fromHash !== '') {
    return fromHash === 'topics' || fromHash === 'for-supervisors' ? { kind: 'home' } : { kind: 'section', id: fromHash }
  }
  const prefix = `${GUARD_GUIDE_PATH}/`
  if (pathname.startsWith(prefix)) {
    const segment = pathname.slice(prefix.length).split('/')[0]
    if (segment !== '') return { kind: 'section', id: safeDecode(segment) }
  }
  return { kind: 'home' }
}

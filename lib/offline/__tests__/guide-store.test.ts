/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetOfflineDBForTests, idbClear, idbGet, idbPut, openOfflineDB } from '@/lib/offline/idb'
import type { LocalSession } from '@/lib/offline/local-session'

const state = vi.hoisted(() => ({
  session: { kind: 'user', id: 'S' } as LocalSession,
  script: [] as LocalSession[], // scripted cookie reads (first to last), then `session`
  sessionId: 'sess-1' as string | null,
  onRead: null as null | ((n: number) => void),
  reads: 0,
  failNext: 0, // idbMetaTransaction calls that abort (resolve undefined) before the real ones run
}))
const spies = vi.hoisted(() => ({ sendNotice: vi.fn() }))

vi.mock('@/lib/offline/local-session', () => ({
  localSessionUser: () => {
    state.reads += 1
    state.onRead?.(state.reads)
    return state.script.length > 0 ? state.script.shift()! : state.session
  },
}))
vi.mock('@/lib/offline/session-cookie', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/offline/session-cookie')>()),
  localSessionId: () => state.sessionId,
}))
vi.mock('@/lib/offline/idb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/offline/idb')>()
  return {
    ...actual,
    idbMetaTransaction: (...args: Parameters<typeof actual.idbMetaTransaction>) => {
      if (state.failNext > 0) {
        state.failNext -= 1
        return Promise.resolve(undefined)
      }
      return actual.idbMetaTransaction(...args)
    },
  }
})
vi.mock('@/lib/offline/notices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/offline/notices')>()),
  sendNotice: spies.sendNotice,
}))

import { isGuideNavigationPath } from '@/lib/guard-guide/paths'
import { isSignedOutLatched, resetSignedOutLatchForTests } from '@/lib/offline/notices'
import {
  GUIDE_CHECKED_KEY,
  GUIDE_MAX_AGE_MS,
  parseGuideTarget,
  refreshGuide,
  resetGuideLostSessionsForTests,
  savedGuideFor,
} from '@/lib/offline/guide-store'

const NOW = 1_800_000_000_000
const DAY = 24 * 3600 * 1000

type Row = { key: string; value: Record<string, unknown>; etag?: string; seq?: number }
const payload = (userId: string, extra: Record<string, unknown> = {}) => ({
  schema: 1,
  userId,
  audience: 'guard',
  guideVersion: '2026-11-17',
  viewer: { roles: ['guard'], supervisorPosition: false },
  sections: [],
  directory: [],
  profile: {},
  ...extra,
})
const putGuide = (userId: string, extra: Record<string, unknown> = {}, etag: string | null = 'e1') =>
  idbPut('meta', { key: 'guide', value: payload(userId, { savedAt: NOW - DAY, ...extra }), ...(etag === null ? {} : { etag }) })
const putStamp = (userId: string, etag: string, checkedAt: number) =>
  idbPut('meta', { key: GUIDE_CHECKED_KEY, value: { userId, etag, checkedAt } })
const row = (key: string) => idbGet<Row>('meta', key)

function stubFetch(res: () => Response | Promise<Response>) {
  const fn = vi.fn(async (_url: string, _init?: RequestInit) => res())
  vi.stubGlobal('fetch', fn)
  return fn
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

describe('guide store', () => {
  beforeEach(async () => {
    state.session = { kind: 'user', id: 'S' }
    state.script = []
    state.sessionId = 'sess-1'
    state.onRead = null
    state.reads = 0
    state.failNext = 0
    spies.sendNotice.mockReset()
    resetSignedOutLatchForTests()
    resetGuideLostSessionsForTests()
    window.localStorage.clear()
    vi.stubGlobal('navigator', { locks: undefined })
    _resetOfflineDBForTests()
    await openOfflineDB()
    await idbClear('meta')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('savedGuideFor (the single admission path)', () => {
    it('admits this user\'s well-formed copy', async () => {
      await putGuide('S')
      const saved = await savedGuideFor(NOW)
      expect(saved).toMatchObject({ state: 'valid', etag: 'e1', checkedAt: NOW - DAY })
    })

    // catches: a supervisor's saved copy rendered to the guard who signs in next on a shared phone (drop the owner comparison -> red)
    it('a record of S with the cookie naming G is none, with no clear having run', async () => {
      await putGuide('S')
      state.session = { kind: 'user', id: 'G' }
      expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
    })

    it.each([{ kind: 'unknown' }, { kind: 'signed-out' }] as LocalSession[])('cookie %o closes admission', async (session) => {
      await putGuide('S')
      state.session = session
      expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
    })

    it.each([
      ['another schema', { schema: 2 }, 'e1'],
      ['no savedAt', { savedAt: undefined }, 'e1'],
      ['NaN savedAt', { savedAt: Number.NaN }, 'e1'],
      ['no etag', {}, null],
    ] as const)('%s is none', async (_n, extra, etag) => {
      await putGuide('S', extra, etag)
      expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
    })

    // catches: a copy living past its 30 days, or dying a day early
    it('exactly 30 days since the check is valid (expires one ms later); one ms more is too-old', async () => {
      await putGuide('S', { savedAt: NOW - GUIDE_MAX_AGE_MS })
      expect(await savedGuideFor(NOW)).toMatchObject({ state: 'valid', expiresAt: NOW + 1 })
      expect(await savedGuideFor(NOW + 1)).toEqual({ state: 'too-old' })
    })

    it('a check stamp renews the 30 days; a stamp for another etag is ignored', async () => {
      await putGuide('S', { savedAt: NOW - 40 * DAY })
      await putStamp('S', 'other-etag', NOW - DAY)
      expect(await savedGuideFor(NOW)).toEqual({ state: 'too-old' })
      await putStamp('S', 'e1', NOW - DAY)
      expect(await savedGuideFor(NOW)).toMatchObject({ state: 'valid', checkedAt: NOW - DAY })
    })

    // catches: a wrong phone clock (a stamp from the future) extending a copy's life
    it('a check more than 5 minutes in the future is too-old, 4 minutes is valid', async () => {
      await putGuide('S', { savedAt: NOW + 6 * 60_000 })
      expect(await savedGuideFor(NOW)).toEqual({ state: 'too-old' })
      await putGuide('S', { savedAt: NOW + 4 * 60_000 })
      expect(await savedGuideFor(NOW)).toMatchObject({ state: 'valid' })
    })

    it('IndexedDB unavailable is none, never a throw', async () => {
      await putGuide('S')
      _resetOfflineDBForTests()
      vi.stubGlobal('indexedDB', undefined)
      expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
    })

    // catches: admitting a copy when the session cannot be told apart (impersonation tokens carry no session_id)
    it('an unreadable cookie session id is none', async () => {
      await putGuide('S')
      state.sessionId = null
      expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
    })
  })

  describe('refreshGuide', () => {
    const ok200 = (userId = 'S', etag = '"e2"') => json(200, payload(userId), { ETag: etag })

    it('200 saves the copy with savedAt and a seq, and writes the check stamp', async () => {
      stubFetch(() => ok200())
      const out = await refreshGuide()
      expect(out).toEqual({ result: 'applied', answered: true })
      const saved = await row('guide')
      expect(saved?.etag).toBe('"e2"')
      expect(typeof saved?.value.savedAt).toBe('number')
      expect(typeof saved?.seq).toBe('number')
      expect((await row(GUIDE_CHECKED_KEY))?.value).toMatchObject({ userId: 'S', etag: '"e2"' })
      expect(await savedGuideFor(Date.now())).toMatchObject({ state: 'valid' })
    })

    it('304 renews: stamp moved, row unchanged, If-None-Match sent', async () => {
      await putGuide('S')
      await putStamp('S', 'e1', 5)
      const fetchFn = stubFetch(() => new Response(null, { status: 304 }))
      const out = await refreshGuide()
      expect(out).toEqual({ result: 'renewed', answered: true })
      expect((fetchFn.mock.calls[0][1]?.headers as Record<string, string>)['If-None-Match']).toBe('e1')
      expect((await row(GUIDE_CHECKED_KEY))?.value.checkedAt).toBeGreaterThan(5)
      expect((await row('guide'))?.value.savedAt).toBe(NOW - DAY)
    })

    // catches: R1-B3, a 200 missing a field the reader dereferences replacing a working copy (or being admitted and throwing)
    it.each([
      ['no sections', { sections: undefined }],
      ['no viewer', { viewer: undefined }],
      ['a viewer without roles', { viewer: {} }],
      ['no directory', { directory: undefined }],
    ])('a 200 with %s commits nothing and keeps the working copy', async (_n, bad) => {
      await putGuide('S')
      stubFetch(() => json(200, payload('S', bad), { ETag: '"e2"' }))
      expect(await refreshGuide()).toMatchObject({ answered: false })
      expect(await row('guide')).toMatchObject({ etag: 'e1' })
    })

    // catches: R1-B3, a stored row without a viewer being admitted (the reader reads record.viewer.roles)
    it('a stored copy without a viewer is none', async () => {
      await putGuide('S', { viewer: undefined })
      expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
    })

    // catches: R1-B5, a copy saved under a fast phone clock staying "too old" after the clock is fixed and the server renews it
    it('a successful 304 after the clock is corrected makes a future-savedAt copy readable', async () => {
      await putGuide('S', { savedAt: NOW + DAY })
      expect(await savedGuideFor(NOW)).toEqual({ state: 'too-old' })
      stubFetch(() => new Response(null, { status: 304 }))
      vi.spyOn(Date, 'now').mockReturnValue(NOW)
      try {
        expect(await refreshGuide()).toEqual({ result: 'renewed', answered: true })
      } finally {
        vi.restoreAllMocks()
      }
      expect(await savedGuideFor(NOW)).toMatchObject({ state: 'valid', checkedAt: NOW })
    })

    // catches: a revoked or retired guide staying readable (403 off-switch / inactive, 404 route gone, 410)
    it.each([403, 404, 410])('%i is a denial: the row and its stamp go, other rows stay', async (status) => {
      await putGuide('S')
      await putStamp('S', 'e1', NOW)
      await idbPut('meta', { key: 'identity', value: { userId: 'S' }, etag: 'i1' })
      await idbPut('meta', { key: 'dataOwner', value: 'S' })
      await idbPut('meta', { key: 'shell:uir', value: 1 })
      stubFetch(() => json(status, { error: 'unavailable' }))
      expect(await refreshGuide()).toEqual({ result: 'denied', answered: true })
      expect(await row('guide')).toBeUndefined()
      expect(await row(GUIDE_CHECKED_KEY)).toBeUndefined()
      for (const key of ['identity', 'dataOwner', 'shell:uir']) expect(await row(key)).toBeDefined()
    })

    // catches: the switch-off rollout leaving rows on a phone that never had a copy
    it('a 403 on an empty phone leaves no guide row and no stamp', async () => {
      stubFetch(() => json(403, { error: 'unavailable' }))
      expect(await refreshGuide()).toMatchObject({ result: 'denied', answered: true })
      expect(await row('guide')).toBeUndefined()
      expect(await row(GUIDE_CHECKED_KEY)).toBeUndefined()
    })

    // catches: keeping a copy that is not this user's after a denial for another account
    it('a denial leaves another user\'s copy and stamp alone', async () => {
      await putGuide('OTHER')
      await putStamp('OTHER', 'e1', NOW)
      stubFetch(() => json(403, { error: 'unavailable' }))
      await refreshGuide()
      expect(await row('guide')).toBeDefined()
      expect(await row(GUIDE_CHECKED_KEY)).toBeDefined()
    })

    it('401 signed-out is not an ordered denial: the row stays, answered, and the cookie read keeps admission closed', async () => {
      await putGuide('S')
      stubFetch(() => json(401, { error: 'signed-out' }))
      const out = await refreshGuide()
      expect(out).toEqual({ result: 'skipped', answered: true })
      expect(await row('guide')).toBeDefined()
      state.session = { kind: 'signed-out' }
      expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
    })

    describe('401 session-lost', () => {
      const lost = (sessionId: unknown) => stubFetch(() => json(401, { error: 'session-lost', sessionId }))

      // catches: the cookie still naming the owner after the auth service confirmed their session gone, so the copy stayed readable
      // (and R1-F1: a background guide check closing every other offline gate in the tab, e.g. unmounting a report being typed)
      it('refuses admission durably (also after a reload), keeps the row, tells other tabs, and latches no other gate', async () => {
        await putGuide('S')
        lost('sess-1')
        expect(await refreshGuide()).toEqual({ result: 'skipped', answered: true })
        expect(await row('guide')).toBeDefined() // not an ordered denial
        expect(isSignedOutLatched({ kind: 'user', id: 'S' })).toBe(false) // forms and the queue stay open
        expect(spies.sendNotice).toHaveBeenCalledWith({ kind: 'deny', resource: 'guide', etag: 'session-lost' })
        expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
        // "reload": memory gone, only safe-storage remains
        resetGuideLostSessionsForTests()
        expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
      })

      // catches: R1-B1, a denial that localStorage refused (quota) leaving the revoked session's copy readable after a reload
      it('when storage refuses the denial the owner\'s row is deleted, so a reload cannot admit it', async () => {
        await putGuide('S')
        lost('sess-1')
        const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('quota', 'QuotaExceededError')
        })
        try {
          expect(await refreshGuide()).toEqual({ result: 'skipped', answered: true })
        } finally {
          setItem.mockRestore()
        }
        expect(await row('guide')).toBeUndefined()
        resetGuideLostSessionsForTests() // "reload"
        expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
      })

      it('when storage refuses the denial another user\'s copy is left alone', async () => {
        await putGuide('OTHER')
        lost('sess-1')
        const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('quota', 'QuotaExceededError')
        })
        try {
          await refreshGuide()
        } finally {
          setItem.mockRestore()
        }
        expect(await row('guide')).toBeDefined()
      })

      const refuseStorage = async () => {
        const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('quota', 'QuotaExceededError')
        })
        try {
          await refreshGuide()
        } finally {
          setItem.mockRestore()
        }
      }

      // catches: R2-B1, a late session-lost answer for an old session deleting the copy the cookie's NEW session saved
      it('when storage refuses the denial, a lost id that is no longer the cookie\'s session deletes nothing', async () => {
        await putGuide('S')
        state.sessionId = 'sess-2' // signed in again (or another user) while the answer for 'sess-1' was in flight
        lost('sess-1')
        await refuseStorage()
        expect(await row('guide')).toBeDefined()
      })

      // catches: R2-B2, an older in-flight 200 recreating the row after the fallback delete (no durable marker survives a reload)
      it('when storage refuses the denial the delete also moves the seed cursor past every issued seq', async () => {
        await putGuide('S')
        await idbPut('meta', { key: 'seed:guide', value: { nextSeq: 5, appliedSeq: 3, revision: 2 } })
        lost('sess-1')
        await refuseStorage()
        expect(await row('guide')).toBeUndefined()
        // the request itself took seq 5 (nextSeq 6); the delete then closes everything issued so far
        expect((await row('seed:guide'))?.value).toEqual({ nextSeq: 7, appliedSeq: 6, revision: 3 })
      })

      // catches: R3-B1, a first-time 200 still in flight in another tab landing after the session was revoked, on a phone with
      // no saved row (the fallback found nothing to delete and left the cursor alone; no durable marker survives a reload)
      it('when storage refuses the denial on an empty phone, an older in-flight 200 from another tab commits nothing', async () => {
        let release!: (res: Response) => void
        const held = new Promise<Response>((resolve) => (release = resolve))
        let calls = 0
        const fetchStub = stubFetch(() => (++calls === 1 ? held : json(401, { error: 'session-lost', sessionId: 'sess-1' })))
        const tabA = refreshGuide() // takes the first seq, its authorized answer is delayed
        await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1))
        vi.resetModules() // tab B: its own module state (no shared in-flight abort, no shared lost-session memory)
        const tabB = await import('@/lib/offline/guide-store')
        const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('quota', 'QuotaExceededError')
        })
        try {
          expect(await tabB.refreshGuide()).toEqual({ result: 'skipped', answered: true })
        } finally {
          setItem.mockRestore()
        }
        release(json(200, payload('S'), { etag: '"e-old"' }))
        await tabA
        expect(await row('guide')).toBeUndefined()
        resetGuideLostSessionsForTests() // "reload"
        expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
      })

      // catches: R2-B3, one aborted fallback transaction leaving the revoked row readable after a reload
      it('when storage refuses the denial an aborted delete is retried once', async () => {
        await putGuide('S')
        stubFetch(() => {
          state.failNext = 1 // armed once the answer is in: the seeder's own transactions ran before it
          return json(401, { error: 'session-lost', sessionId: 'sess-1' })
        })
        await refuseStorage()
        expect(await row('guide')).toBeUndefined()
        resetGuideLostSessionsForTests() // "reload"
        expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
      })

      it('another session id of the same user is unaffected', async () => {
        await putGuide('S')
        lost('sess-1')
        await refreshGuide()
        state.sessionId = 'sess-2'
        expect(await savedGuideFor(NOW)).toMatchObject({ state: 'valid' })
      })

      // catches: a malformed 401 body being taken as a denial (and so wiping or blocking a good copy)
      it.each([[undefined], [''], [42], [null]])('sessionId %o is not a denial: nothing recorded, answered false', async (id) => {
        await putGuide('S')
        lost(id)
        expect(await refreshGuide()).toEqual({ result: 'skipped', answered: false })
        expect(isSignedOutLatched({ kind: 'user', id: 'S' })).toBe(false)
        expect(spies.sendNotice).not.toHaveBeenCalled()
        expect(await savedGuideFor(NOW)).toMatchObject({ state: 'valid' })
      })

      it('a lost id that is not the cookie\'s current session is recorded but latches nobody', async () => {
        await putGuide('S')
        lost('old-session')
        await refreshGuide()
        expect(isSignedOutLatched({ kind: 'user', id: 'S' })).toBe(false)
        expect(await savedGuideFor(NOW)).toMatchObject({ state: 'valid' })
        state.sessionId = 'old-session'
        expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
      })
    })

    // catches: a server hiccup (or a login redirect) wiping or extending the saved copy
    it.each([
      ['503', () => json(503, { error: 'unavailable' })],
      ['429', () => json(429, {})],
      ['a 200 without an etag', () => json(200, payload('S'))],
      ['a 200 of another schema', () => json(200, { ...payload('S'), schema: 2 }, { ETag: '"x"' })],
      ['an unrecognised 401', () => json(401, { error: 'whatever' })],
    ])('%s leaves row and stamp as they were and is not an answer', async (_n, make) => {
      await putGuide('S')
      await putStamp('S', 'e1', 7)
      stubFetch(make)
      const out = await refreshGuide()
      expect(out.answered).toBe(false)
      expect(await row('guide')).toMatchObject({ etag: 'e1' })
      expect((await row(GUIDE_CHECKED_KEY))?.value.checkedAt).toBe(7)
    })

    // catches: R2-B4, a 200 whose sections hold a malformed element replacing a working copy (the topic list then throws)
    it('a 200 with a malformed section commits nothing, and a stored row with one is none', async () => {
      await putGuide('S')
      stubFetch(() => json(200, payload('S', { sections: [null] }), { ETag: '"e2"' }))
      expect(await refreshGuide()).toMatchObject({ answered: false })
      expect(await row('guide')).toMatchObject({ etag: 'e1' })
      await putGuide('S', { sections: [{ id: 'x', title: 'X' }] }) // no blocks array
      expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
    })

    // catches: #3090, a null block passing the section check: the offline topic list builds every topic's search text, so
    // one bad block would break the whole list, not just that topic
    it('a 200 with a null or typeless block commits nothing, and a stored row with one is none', async () => {
      await putGuide('S')
      stubFetch(() => json(200, payload('S', { sections: [{ id: 'x', title: 'X', blocks: [null] }] }), { ETag: '"e2"' }))
      expect(await refreshGuide()).toMatchObject({ answered: false })
      expect(await row('guide')).toMatchObject({ etag: 'e1' })
      await putGuide('S', { sections: [{ id: 'x', title: 'X', blocks: [{ text: 'no type' }] }] })
      expect(await savedGuideFor(NOW)).toEqual({ state: 'none' })
    })

    it('a redirect and a rejected fetch are not answers', async () => {
      await putGuide('S')
      const redirected = new Response('<html></html>', { status: 200, headers: { ETag: '"e9"' } })
      Object.defineProperty(redirected, 'redirected', { value: true })
      stubFetch(() => redirected)
      expect(await refreshGuide()).toEqual({ result: 'skipped', answered: false })
      stubFetch(() => Promise.reject(new TypeError('offline')))
      expect(await refreshGuide()).toEqual({ result: 'skipped', answered: false })
      expect(await row('guide')).toMatchObject({ etag: 'e1' })
    })

    // catches: a stamp written for a user who signed out between the commit and the stamp (it would renew nothing of theirs)
    // catches: R1-B6, reporting a renewal that did not move the 30-day clock (the seeder retries only 'failed')
    it('cookie signed-out between the renewal and the stamp: no stamp, and not reported as renewed', async () => {
      await putGuide('S')
      stubFetch(() => new Response(null, { status: 304 }))
      // reads: 1 refreshGuide start, 2 runOrderedSeed, 3 commit callback, 4 stamp callback
      state.script = [{ kind: 'user', id: 'S' }, { kind: 'user', id: 'S' }, { kind: 'user', id: 'S' }, { kind: 'signed-out' }]
      expect(await refreshGuide()).toMatchObject({ result: 'failed' })
      expect(await row(GUIDE_CHECKED_KEY)).toBeUndefined()
    })

    // catches: the check stamp recreated after the sign-out clear removed the copy
    it('a clear between the renewal and the stamp: no stamp recreated', async () => {
      await putGuide('S')
      stubFetch(() => new Response(null, { status: 304 }))
      state.onRead = (n) => {
        if (n === 3) void idbClear('meta') // queued after the commit transaction, before the stamp transaction
      }
      expect(await refreshGuide()).toMatchObject({ result: 'failed' })
      expect(await row('guide')).toBeUndefined()
      expect(await row(GUIDE_CHECKED_KEY)).toBeUndefined()
    })
  })

  describe('parseGuideTarget / isGuideNavigationPath', () => {
    const G = '/dashboard/reports/guard/guide'
    it.each([
      [G, '', { kind: 'home' }],
      ['/offline/guide', '', { kind: 'home' }],
      [`${G}/contacts`, '', { kind: 'section', id: 'contacts' }],
      [`${G}/contacts/`, '', { kind: 'section', id: 'contacts' }],
      [G, '#sup-beyond-12', { kind: 'section', id: 'sup-beyond-12' }],
      ['/offline/guide', '#contacts', { kind: 'section', id: 'contacts' }],
      [G, '#topics', { kind: 'home' }],
      [G, '#for-supervisors', { kind: 'home' }],
      [`${G}/contacts`, '#topics', { kind: 'home' }],
      [`${G}/contacts`, '#', { kind: 'section', id: 'contacts' }],
      [G, '#%E0%A4%A', { kind: 'section', id: '%E0%A4%A' }],
    ])('%s %s', (pathname, hash, expected) => {
      expect(parseGuideTarget(pathname, hash)).toEqual(expected)
    })

    it.each([
      [G, true],
      [`${G}/contacts`, true],
      ['/offline/guide', false],
      ['/dashboard/reports/guard/guided', false],
      ['/dashboard/reports/guard', false],
    ])('isGuideNavigationPath(%s) = %s', (pathname, expected) => {
      expect(isGuideNavigationPath(pathname)).toBe(expected)
    })
  })
})

import { test, expect, type BrowserContext, type Page } from '../fixtures/test'
import { createChunks, isChunkLike, stringFromBase64URL, stringToBase64URL } from '@supabase/ssr'
import { authStorageKey, combineChunksSync, decodeSessionUser, type LocalSession } from '../../lib/offline/local-session'
import { activateSw, guardUserId, readCookieString, useGuard } from './helpers'

// Spike S1, the real-browser half (plan Task 4; spec §5 line 590). Task 3 proved decodeSessionUser() on synthetic strings in
// node; these probes prove the OBSERVATION it stands on: in a real Chromium page, `document.cookie` carries the signed-in
// session cookie the production build wrote (not HttpOnly), keeps it when the token is expired and the network is gone, shows
// nothing when it is cleared, and never shows a torn rewrite as the OLD user. If S1c or S1a goes red the whole admission rule
// (A0) has nothing to stand on: stop, do not build on it.
//
// Needs the production build (`E2E_SERVER=start`, as e2e.yml does) and the seeded offline guards (e2e/fixtures/test-env.sh);
// S1a/S1b/S1c skip themselves when guard A's state is absent. S1d needs neither (it fabricates two synthetic sessions).
// `context.setOffline` is enough here: these cases only read `document.cookie` in-page. Anything that navigates offline uses
// the reverse proxy of helpers.ts (setOffline leaks for the service worker's own fetches).

const KEY = authStorageKey(process.env.NEXT_PUBLIC_SUPABASE_URL ?? 'http://127.0.0.1:55321')
const BASE64_PREFIX = 'base64-'

const SIGNED_OUT: LocalSession = { kind: 'signed-out' }
const UNKNOWN: LocalSession = { kind: 'unknown' }

type Session = Record<string, unknown> & { user: Record<string, unknown> }

// --- cookie plumbing (node side, through the browser context) ---------------------------------------------------------

async function sessionCookies(context: BrowserContext) {
  return (await context.cookies()).filter((c) => isChunkLike(c.name, KEY))
}

async function readSessionJson(context: BrowserContext): Promise<Session> {
  const byName = new Map((await sessionCookies(context)).map((c) => [c.name, c.value]))
  const joined = combineChunksSync(KEY, (name) => byName.get(name))
  if (!joined) throw new Error('the page has no session cookie to rewrite')
  const json = joined.startsWith(BASE64_PREFIX) ? stringFromBase64URL(joined.slice(BASE64_PREFIX.length)) : joined
  return JSON.parse(json) as Session
}

function encodeSession(value: object): { name: string; value: string }[] {
  return createChunks(KEY, BASE64_PREFIX + stringToBase64URL(JSON.stringify(value)))
}

/** Replace every session cookie of the context with `chunks` (stale names removed first, like the library does). */
async function setSessionCookies(context: BrowserContext, chunks: { name: string; value: string }[], httpOnly = false) {
  for (const existing of await sessionCookies(context)) await context.clearCookies({ name: existing.name })
  await context.addCookies(
    chunks.map(({ name, value }) => ({
      name,
      value,
      domain: 'localhost',
      path: '/',
      expires: Math.floor(Date.now() / 1000) + 60 * 60 * 24,
      httpOnly,
      secure: false,
      sameSite: 'Lax' as const,
    })),
  )
}

const readSession = async (page: Page): Promise<LocalSession> => decodeSessionUser(await readCookieString(page), KEY)

async function openSignedInGuardA(page: Page) {
  await page.goto('/dashboard')
  await expect(page).not.toHaveURL(/\/login/)
  await activateSw(page)
}

// The S1c assertion, shared with its probe below so the probe proves THIS assertion can fail.
async function assertSessionReadableFromDocumentCookie(page: Page) {
  expect(await readSession(page)).toEqual({ kind: 'user', id: guardUserId('a') })
}

// --- S1a / S1b / S1c: the real signed-in guard ------------------------------------------------------------------------

test.describe('S1 real browser: guard A signed in', () => {
  useGuard(test, 'a')

  test('S1c: the signed-in session cookie is readable from document.cookie (not HttpOnly)', async ({ page, context }) => {
    await openSignedInGuardA(page)
    expect((await sessionCookies(context)).length).toBeGreaterThan(0)
    expect((await sessionCookies(context)).every((c) => !c.httpOnly)).toBe(true)
    await assertSessionReadableFromDocumentCookie(page)
  })

  test('S1c probe: with the session cookie HttpOnly the S1c assertion goes red (the probe can fail)', async ({ page, context }) => {
    await openSignedInGuardA(page)
    const same = (await sessionCookies(context)).map(({ name, value }) => ({ name, value }))
    await setSessionCookies(context, same, true)
    expect((await sessionCookies(context)).every((c) => c.httpOnly)).toBe(true)
    // document.cookie no longer shows the session: a signed-in user reads as signed-out ...
    expect(await readSession(page)).toEqual(SIGNED_OUT)
    // ... so the very assertion S1c makes is red. (Proved by catching it, not by leaving a red test behind.)
    await expect(assertSessionReadableFromDocumentCookie(page)).rejects.toThrow()
  })

  for (const variant of ['single cookie', 'chunked (padded user_metadata)'] as const) {
    test(`S1a: expired token and offline -> still user, ${variant}`, async ({ page, context }) => {
      await openSignedInGuardA(page)
      const real = await readSessionJson(context)
      expect(real.user.id).toBe(guardUserId('a'))
      const expiredAt = Math.floor(Date.now() / 1000) - 3600

      const rewritten: Session =
        variant === 'single cookie'
          ? {
              // a minimal session: small enough for one cookie, same identity and tokens
              access_token: real.access_token,
              token_type: real.token_type,
              expires_in: 3600,
              expires_at: expiredAt,
              refresh_token: real.refresh_token,
              user: { id: real.user.id, aud: real.user.aud, role: real.user.role, email: real.user.email },
            }
          : {
              ...real,
              expires_in: 3600,
              expires_at: expiredAt,
              user: { ...real.user, user_metadata: { ...(real.user.user_metadata as object), pad: 'x'.repeat(4000) } },
            }
      const chunks = encodeSession(rewritten)
      if (variant === 'single cookie') expect(chunks.map((c) => c.name)).toEqual([KEY])
      else expect(chunks.length).toBeGreaterThanOrEqual(2)

      // Offline first, then rewrite: no window in which the page's own client could refresh the token we are expiring.
      await context.setOffline(true)
      await setSessionCookies(context, chunks)

      expect(await readSession(page)).toEqual({ kind: 'user', id: guardUserId('a') })
      // The page is still alive and still holds its state (not reloaded, not signed out by a failed refresh).
      expect(await page.evaluate(() => document.readyState)).toBe('complete')
    })
  }

  test('S1b: cleared cookies -> signed-out; corrupted value -> unknown', async ({ page, context }) => {
    await openSignedInGuardA(page)
    expect((await readSession(page)).kind).toBe('user')

    for (const existing of await sessionCookies(context)) await context.clearCookies({ name: existing.name })
    expect(await readSession(page)).toEqual(SIGNED_OUT)

    // corrupted: not base64
    await setSessionCookies(context, [{ name: KEY, value: `${BASE64_PREFIX}!!!not*base64!!!` }])
    expect(await readSession(page)).toEqual(UNKNOWN)
    // valid base64, not JSON
    await setSessionCookies(context, [{ name: KEY, value: BASE64_PREFIX + stringToBase64URL('{"user":') }])
    expect(await readSession(page)).toEqual(UNKNOWN)
    // valid JSON without a user id
    await setSessionCookies(context, [{ name: KEY, value: BASE64_PREFIX + stringToBase64URL('{"user":{}}') }])
    expect(await readSession(page)).toEqual(UNKNOWN)
  })
})

// --- S1d: a torn rewrite is never read as the OLD user ----------------------------------------------------------------
//
// The browser client rewrites the session as: the stale chunk names removed first, then `<key>.0`, `<key>.1`, ... set in index
// order (@supabase/ssr cookies.js setItem; Fable F9). Another tab or window can read `document.cookie` between any two of
// those writes. Two pages of ONE context stand in for them: the reader spins on `document.cookie` (a MessageChannel loop, so
// it yields to other tasks and is never timer-throttled), the writer replays the library's order with `document.cookie =`
// writes from `evaluate`. Neither page loads the app (a fulfilled blank document on the app's origin), so nothing else touches
// the cookies. The sessions are synthetic: unsigned fake JWTs, which is all decodeSessionUser() looks at.

test.describe('S1d: mid-rewrite reads', () => {
  test.use({ storageState: { cookies: [], origins: [] } })
  // One worker, in order: the summary line below is printed once and covers every variant.
  test.describe.configure({ mode: 'serial' })

  const USER_A = 'e2e00000-0000-4000-8000-00000000f1d1'
  const USER_B = 'e2e00000-0000-4000-8000-00000000f1d2'
  const BLANK = '/__s1d-blank'

  const fakeJwt = (sub: string) =>
    [
      stringToBase64URL(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
      stringToBase64URL(JSON.stringify({ sub, role: 'authenticated', exp: 4102444800 })),
      's'.repeat(43),
    ].join('.')

  // Pads sit BEFORE and/or AFTER `user`, so a chunk boundary can fall between the access token and the user object: then
  // `new.0 + old.1` is valid JSON naming the old user with the new user's token, the splice the `sub` cross-check exists for.
  const fakeSession = (id: string, shape: { before: number; after: number }) => ({
    access_token: fakeJwt(id),
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: 4102444800,
    refresh_token: `r-${id.slice(-4)}`,
    ...(shape.before ? { pad_before: 'x'.repeat(shape.before) } : {}),
    user: { id, aud: 'authenticated', role: 'authenticated', email: `${id.slice(-4)}@example.test` },
    ...(shape.after ? { pad_after: 'y'.repeat(shape.after) } : {}),
  })

  const variants = [
    { name: 'equal shape, 2 chunks', a: { before: 3000, after: 0 }, b: { before: 3000, after: 0 } },
    { name: 'equal shape, 3 chunks', a: { before: 3000, after: 3000 }, b: { before: 3000, after: 3000 } },
    { name: '3 chunks -> 1 chunk', a: { before: 3000, after: 3000 }, b: { before: 0, after: 0 } },
    { name: '1 chunk -> 3 chunks', a: { before: 0, after: 0 }, b: { before: 3000, after: 3000 } },
  ]
  // gap 0 = the library's own pace (writes back to back); gap 20 = a deliberately slow rewrite, so a torn state is certain to
  // be observable and the `sub` cross-check is exercised rather than merely not hit.
  const gaps = [0, 20]

  // The longest non-user run measured at the library's real pace, over every variant: feeds CONFIRM_DELAY_MS (plan Task 7).
  let realPaceMaxMs = 0
  test.afterAll(() => {
    // eslint-disable-next-line no-console
    console.log(`S1D_OBSERVED_MAX_NONUSER_MS_REAL_PACE=${realPaceMaxMs.toFixed(2)} (confirm delay = max(300, 2 x this))`)
  })

  for (const variant of variants) {
    for (const gapMs of gaps) {
      test(`S1d: ${variant.name}, gap ${gapMs} ms: a torn read never names a user`, async ({ context, baseURL }) => {
        await context.route(`${baseURL}${BLANK}`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>s1d</title>' }))
        const reader = await context.newPage()
        const writer = await context.newPage()
        await reader.goto(BLANK)
        await writer.goto(BLANK)

        const oldChunks = encodeSession(fakeSession(USER_A, variant.a))
        const newChunks = encodeSession(fakeSession(USER_B, variant.b))
        await setSessionCookies(context, oldChunks)
        expect(await readSession(reader)).toEqual({ kind: 'user', id: USER_A })
        const rawOld = await reader.evaluate(() => document.cookie)

        // Start the reader (not awaited), let it spin, then rewrite from the writer page, then collect.
        const timeline = reader.evaluate(
          (durationMs) =>
            new Promise<{ value: string; first: number; last: number }[]>((resolve) => {
              const now = () => performance.timeOrigin + performance.now()
              const runs: { value: string; first: number; last: number }[] = []
              const end = performance.now() + durationMs
              const channel = new MessageChannel()
              channel.port1.onmessage = () => {
                for (let i = 0; i < 25; i++) {
                  const value = document.cookie
                  const t = now()
                  const run = runs[runs.length - 1]
                  if (run && run.value === value) run.last = t
                  else runs.push({ value, first: t, last: t })
                }
                if (performance.now() < end) channel.port2.postMessage(0)
                else resolve(runs)
              }
              channel.port2.postMessage(0)
            }),
          1500,
        )
        timeline.catch(() => undefined) // a writer failure must not leave this promise unhandled; it is awaited below
        await new Promise((r) => setTimeout(r, 400))

        await writer.evaluate(
          ({ oldNames, chunks, gap }) => {
            const spin = (ms: number) => {
              const until = performance.now() + ms
              while (performance.now() < until) {
                /* spin: no timers, so a background page cannot throttle the gap */
              }
            }
            const keep = new Set(chunks.map((c) => c.name))
            const ops: (() => void)[] = [
              ...oldNames.filter((n) => !keep.has(n)).map((n) => () => { document.cookie = `${n}=; path=/; max-age=0; SameSite=Lax` }),
              ...chunks.map((c) => () => { document.cookie = `${c.name}=${c.value}; path=/; max-age=34560000; SameSite=Lax` }),
            ]
            ops.forEach((op, i) => {
              op()
              if (i < ops.length - 1) spin(gap)
            })
          },
          { oldNames: oldChunks.map((c) => c.name), chunks: newChunks, gap: gapMs },
        )
        const runs = await timeline
        const rawNew = runs[runs.length - 1].value

        const decoded = runs.map((r) => ({ ...r, session: decodeSessionUser(r.value, KEY) }))
        // 1. A TORN state never names a user. The reader and the writer are different pages, so cookie visibility across them lags:
        //    a read stamped after the writer's first write can still see the COMPLETE old cookie string, a consistent state that
        //    correctly decodes to the old user (CI run 42994796075). The F9 property is therefore: any read whose raw string is
        //    neither the complete old nor the complete new cookie string must decode to unknown / signed-out, never to a user.
        const tornNamedUser = decoded.filter((r) => r.value !== rawOld && r.value !== rawNew && r.session.kind === 'user')
        expect(
          tornNamedUser.map((r) => ({ session: r.session, value: r.value })),
          'a torn cookie string (neither the complete old nor the complete new one) decoded to a user',
        ).toEqual([])
        // 1b. Once the complete new string has been read, the old one never comes back.
        const firstNew = decoded.findIndex((r) => r.value === rawNew)
        expect(firstNew, 'the complete new cookie string was never read').toBeGreaterThanOrEqual(0)
        expect(
          decoded.slice(firstNew).filter((r) => r.value === rawOld),
          'the complete old cookie string was read again after the complete new one',
        ).toEqual([])
        // 2. It started as A and ended as B (so the loop really observed the rewrite).
        expect(decoded[0].session).toEqual({ kind: 'user', id: USER_A })
        expect(decoded[decoded.length - 1].session).toEqual({ kind: 'user', id: USER_B })
        // 3. The slow rewrite must have been observed mid-way (otherwise this case proved nothing).
        const midReads = decoded.filter((r) => r.session.kind !== 'user')
        if (gapMs >= 20) expect(midReads.length, 'the slow rewrite was never observed torn').toBeGreaterThan(0)

        // Longest stretch of non-user reads: from the last read that was a user to the first read that is a user again.
        let maxNonUserMs = 0
        for (let i = 1; i < decoded.length; i++) {
          if (decoded[i].session.kind !== 'user') continue
          let j = i - 1
          while (j >= 0 && decoded[j].session.kind !== 'user') j--
          if (j >= 0 && j < i - 1) maxNonUserMs = Math.max(maxNonUserMs, decoded[i].first - decoded[j].last)
        }
        const kinds = [...new Set(midReads.map((r) => r.session.kind))].join(',') || 'none'
        // eslint-disable-next-line no-console
        console.log(`S1D_OBSERVED variant="${variant.name}" gapMs=${gapMs} maxNonUserRunMs=${maxNonUserMs.toFixed(2)} nonUserKinds=${kinds} runs=${decoded.length}`)
        test.info().annotations.push({ type: 'S1d observed', description: `${variant.name}, gap ${gapMs}: max non-user run ${maxNonUserMs.toFixed(2)} ms (${kinds})` })
        if (gapMs === 0) realPaceMaxMs = Math.max(realPaceMaxMs, maxNonUserMs)
      })
    }
  }
})

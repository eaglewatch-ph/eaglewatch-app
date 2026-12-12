import { expect } from '../fixtures/test'
import { SHELL_CACHE_NAME } from '../../lib/offline/cold-open-forms'
import {
  UIR_PATH,
  activateSw,
  disableShellWarmer,
  goOffline,
  guardUserId,
  MAIN_FORM,
  offlineTest as test,
  openFormOnline,
  useGuard,
  waitForCachedShell,
  openShell,
} from './helpers'

// Spike S5 re-confirmed on the production build (plan Tasks 2 and 18): what Next really sends in `Vary`, that the window can
// find a shell the service worker stored from a navigation, and that a shell the WINDOW puts in the cache is served offline
// by the worker's NetworkFirst rule (the OD8 warmer's mechanism).

useGuard(test, 'a')

// Real Vary of an App Router document (next/dist/server/base-server.js + compression), as recorded by spike S5. `, next-url`
// is added only for interceptable routes; the UIR form is not one.
const EXPECTED_VARY = 'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch, accept-encoding'

test.describe('S5: shell cache and Vary', () => {
  test('window cache.match finds a shell stored from a navigation; real Vary; a window-put shell is served offline', async ({ page, context, net }) => {
    await disableShellWarmer(context)
    await page.goto(net.url('/dashboard'))
    await activateSw(page)
    const A = guardUserId('a')
    await openFormOnline(page, net, UIR_PATH, A)
    await waitForCachedShell(page, SHELL_CACHE_NAME, UIR_PATH)

    // (1) The window finds the navigation-stored shell with a plain match (no ignoreVary), on the cache and on caches.
    const found = await page.evaluate(
      async ({ name, p }) => {
        const cache = await caches.open(name)
        const viaCache = await cache.match(p)
        const viaCaches = await caches.match(p)
        return { viaCache: viaCache !== undefined, viaCaches: viaCaches !== undefined, vary: viaCache?.headers.get('vary') ?? null }
      },
      { name: SHELL_CACHE_NAME, p: UIR_PATH },
    )
    expect(found.viaCache).toBe(true)
    expect(found.viaCaches).toBe(true)

    // (2) The real Vary header equals what spike S5 recorded (case-insensitive: HTTP header values are compared as tokens).
    expect(found.vary?.toLowerCase()).toBe(EXPECTED_VARY)

    // (3) A shell the WINDOW puts (fetch + cache.put, the OD8 mechanism) under a distinct query is served offline by the SW.
    const putUrl = `${UIR_PATH}?e2e-s5-put=1`
    const putOk = await page.evaluate(
      async ({ name, url }) => {
        const res = await fetch(url, { credentials: 'same-origin' })
        if (res.status !== 200 || res.redirected) return false
        await (await caches.open(name)).put(new Request(url), res)
        return true
      },
      { name: SHELL_CACHE_NAME, url: putUrl },
    )
    expect(putOk).toBe(true)

    await goOffline(context, net)
    const forwardedBefore = net.forwarded
    await page.goto(net.url(putUrl))
    await expect(openShell(page, A)).toBeVisible()
    await expect(page.locator(MAIN_FORM).first()).toBeVisible()
    expect(net.forwarded).toBe(forwardedBefore) // served by the worker from its cache, nothing reached the app
  })
})

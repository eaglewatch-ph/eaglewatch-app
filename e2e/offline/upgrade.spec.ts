import fs from 'node:fs'
import path from 'node:path'
import { expect } from '../fixtures/test'
import { draftKey } from '../../lib/forms/draft-storage'
import {
  UIR_PATH,
  disableShellWarmer,
  goOffline,
  guardUserId,
  holdBackServiceWorker,
  muteSwMessageListeners,
  offlineTest as test,
  readQueue,
  registerRealSw,
  SEED_BACKOFF_ATTEMPTS,
  seedQueueItem,
  useGuard,
  waitForOfflineDb,
  waitForSwActivated,
} from './helpers'

// Upgrade scenarios (plan Task 18, scenarios 2 and 3; spec A8.2 / A8.3). Both need to choose WHEN the new service worker
// appears, so every page here loads with the app's own registration held back (holdBackServiceWorker): uncontrolled, no
// registration, like a phone that has not met the new worker. registerRealSw() then brings the real /sw.js in, and its real
// `activate` (claim, delete the pre-v2 cache, handshake with every open window) runs against the state the test prepared.

useGuard(test, 'a')

const A = () => guardUserId('a')
const FIXTURE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'pre-foundation', 'uir-new.html'), 'utf8')
const PRE_FOUNDATION_MARKER = 'PRE-FOUNDATION-SHELL-MARKER-7f3a9c21'
const OLD_CACHE = 'offline-form-shells'

test.describe('service worker upgrade', () => {
  test('2. pre-foundation shell is not served; old cache is gone; draft and queued item remain', async ({ page, context, net }) => {
    await disableShellWarmer(context)
    await holdBackServiceWorker(context)
    await page.goto(net.url('/dashboard'))
    await waitForOfflineDb(page) // the app's own open of the offline database (queue store)
    expect(await page.evaluate(() => navigator.serviceWorker.controller === null)).toBe(true)

    // The state an old build left: a shell in the OLD cache name, a saved draft, one report waiting to send.
    // HONEST LIMIT: seeded by this test, in a page that already runs the new build (an old build's worker cannot run next to
    // the new one in one build). The new worker's rule and cleanup are cache-NAME based, so this proves "never served, old
    // cache deleted" as a captured shell would; the true cross-build upgrade is on the owner's phone checklist.
    // See e2e/fixtures/pre-foundation/README.md.
    const draftMarker = `E2E-2-DRAFT-${process.pid}`
    await page.evaluate(
      async ({ cacheName, uirPath, html }) => {
        const cache = await caches.open(cacheName)
        await cache.put(new Request(uirPath), new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }))
      },
      { cacheName: OLD_CACHE, uirPath: UIR_PATH, html: FIXTURE },
    )
    expect(await page.evaluate((n) => caches.has(n), OLD_CACHE)).toBe(true)
    const key = draftKey('guard-uir', A())
    await page.evaluate(([k, m]) => localStorage.setItem(k, JSON.stringify({ v: 1, savedAt: Date.now(), data: { what_text: m } })), [key, draftMarker])
    // The item must exist BEFORE the worker activates (that is what this test proves it survives), and the page is still online
    // then, so QueueRunner's drains (mount, online, backoff timer) could replay this synthetic row (its payload is not a real
    // report) and mark it failed (#2079). Seeded waiting in the retry backoff, it is not due: the runner leaves it alone.
    await seedQueueItem(page, { id: 'e2e-2-item', userId: A(), status: 'pending', label: 'UIR — SYNTH-2-LABEL', waitingInBackoff: true })

    // The new worker arrives and activates for real.
    await registerRealSw(page)
    await waitForSwActivated(page, '/')
    await expect.poll(() => page.evaluate((n) => caches.has(n), OLD_CACHE), { message: 'old shell cache deleted by activate' }).toBe(false)
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null) // the activate claim

    // Offline cold open of the form: the pre-foundation shell must NOT be served (v2 has no entry yet): the hub answers.
    await goOffline(context, net)
    await page.goto(net.url(UIR_PATH)).catch(() => null)
    await expect(page.getByRole('button', { name: 'Retry now' })).toBeVisible()
    await expect(page.locator('body')).not.toContainText(PRE_FOUNDATION_MARKER)

    // Nothing of the user's was touched.
    expect(await page.evaluate((k) => localStorage.getItem(k) ?? '', key)).toContain(draftMarker)
    const queue = await readQueue(page)
    expect(queue.map((q) => q.id)).toEqual(['e2e-2-item'])
    expect(queue[0]).toMatchObject({ userId: A(), status: 'pending', attempts: SEED_BACKOFF_ATTEMPTS }) // as seeded: no replay claimed it
  })

  test('3. old tab is reloaded by the handshake', async ({ page, context, net }) => {
    // Page 1 simulates an old build: it never answers the SW's hello (message listeners dropped). Honest limit: that is the
    // new build minus the responder, not base code; the real cross-build upgrade is on the owner's phone checklist.
    await holdBackServiceWorker(context)
    await muteSwMessageListeners(page)
    const healthy = await context.newPage() // a current page, with its responder
    await page.goto(net.url('/dashboard'))
    await healthy.goto(net.url('/dashboard'))
    await page.evaluate(() => ((window as unknown as { __e2eOldTab?: number }).__e2eOldTab = 1))
    await healthy.evaluate(() => ((window as unknown as { __e2eOldTab?: number }).__e2eOldTab = 1))

    await registerRealSw(page) // activate: claim, then hello to both windows
    // The silent page is navigated to its own URL after the handshake timeout: its in-memory marker disappears.
    await page.waitForFunction(() => (window as unknown as { __e2eOldTab?: number }).__e2eOldTab === undefined, undefined, { timeout: 60_000 })
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 30_000 })
    // The answering page was left alone.
    expect(await healthy.evaluate(() => (window as unknown as { __e2eOldTab?: number }).__e2eOldTab)).toBe(1)
  })

  test('3 (variant). navigation rejected / offline right after activation: no crash, residual recorded', async ({ page, context, net }) => {
    // client.navigate() is refused for a window the new worker does not control. Modelled for real by giving the new worker a
    // narrower scope than the page, so the silent page is listed by matchAll({includeUncontrolled}) but is not its client.
    // (An offline moment exactly between install and activate cannot be timed from a test; the S2 spike recorded that a
    // navigate() attempted offline resolves null without throwing.) Expected: activation completes, the page is NOT reloaded,
    // it keeps its state, and that residual is recorded.
    const scope = '/e2e-handshake-scope/'
    await holdBackServiceWorker(context)
    await muteSwMessageListeners(page)
    await page.goto(net.url('/dashboard'))
    await page.evaluate(() => ((window as unknown as { __e2eOldTab?: number }).__e2eOldTab = 1))

    await registerRealSw(page, scope)
    await waitForSwActivated(page, scope) // 'activated' only once activate's waitUntil (the whole handshake) has settled
    expect(await page.evaluate(() => (window as unknown as { __e2eOldTab?: number }).__e2eOldTab)).toBe(1)
    expect(await page.evaluate((s) => navigator.serviceWorker.getRegistration(s).then((r) => r?.active?.state ?? 'none'), scope)).toBe('activated')
    test.info().annotations.push({
      type: 'residual',
      description: 'An old tab the new worker does not control is not reloaded (navigate() refused); it keeps working on its old code until its next navigation. Phone checklist item.',
    })
  })
})

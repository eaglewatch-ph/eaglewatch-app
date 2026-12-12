import { expect, type Page } from '../fixtures/test'
import { PROFILE_COOKIE_NAME } from '../../lib/auth/profile-cookie'
import { COLD_OPEN_FORMS, SHELL_CACHE_NAME } from '../../lib/offline/cold-open-forms'
import {
  UIR_PATH,
  REFUSAL_TEXT,
  activateSw,
  corruptSessionCookie,
  deleteFiledUirs,
  disableShellWarmer,
  fillUir,
  filedUirs,
  goOffline,
  goOnline,
  guardUserId,
  identityUserId,
  leaveErrorPage,
  MAIN_FORM,
  nudgeSessionReads,
  offlineTest as test,
  openFormOnline,
  readMeta,
  readQueue,
  renewGuardState,
  savedGuideSections,
  setProfileStatus,
  seedQueueItem,
  signOutViaMenu,
  skipUnlessBothGuards,
  submitUir,
  swCacheKeys,
  switchAccount,
  useGuard,
  waitForCachedShell,
  waitForIdentity,
  openShell,
} from './helpers'

// Real-browser proofs of the shared-phone foundation (plan Task 18; spec A9 list 1-7). Production build with the service
// worker (E2E_SERVER=start), two seeded guards, and the switchable proxy of helpers.ts for every offline navigation: the
// browser only ever talks to `net.origin`. Switching accounts WITHOUT the menu is a cookie swap on the context, so the
// previous account's offline data is left exactly as it was (that is the situation the gate exists for).
//
// Assertions read the DOM, IndexedDB, Cache Storage and the server rows; no screenshots. The scenarios that need a fully
// controlled shell cache switch the OD8 warmer off (Save-Data) so it cannot fill in the cache behind the test's back.

useGuard(test, 'a')
skipUnlessBothGuards(test)

const A = () => guardUserId('a')
const B = () => guardUserId('b')
// e2e/fixtures/seed-db.mjs seeds guard A's profile with this full_name.
const A_NAME = 'E2E Offline Guard A'

// Tests 1 and 4 sign A out through the real menu, which revokes EVERY session of A (supabase-js signOut is global), including
// the one in A's storage-state file: give the next test a fresh one.
test.afterEach(async () => {
  await renewGuardState('a')
})

// components/offline/AnotherAccountLine.tsx: pending list "N report(s) from another account is/are waiting on this phone. …";
// failed list "N report(s) from another account could not be sent. …". Either variant (and 1 or many) matches.
const ANOTHER_ACCOUNT_LINE = /reports? from another account (?:(?:is|are) waiting on this phone|could not be sent)/

async function startAsA(page: Page, net: { url(p: string): string }): Promise<void> {
  await page.goto(net.url('/dashboard'))
  await activateSw(page)
  await waitForIdentity(page, A())
}

test.describe('shared phone: account switches', () => {
  test("1. B on A's phone: hub says Needs signal; B's own freshly opened form works offline and queues under B", async ({ page, context, net }) => {
    // Proves HYGIENE (sign-out deleted A's shell), not the gate: see 1b for the gate (Fable F6).
    await disableShellWarmer(context)
    await startAsA(page, net)
    await openFormOnline(page, net, UIR_PATH, A())
    await waitForCachedShell(page, SHELL_CACHE_NAME, UIR_PATH)

    await signOutViaMenu(page) // the real menu: beforeSignOut() tidies this phone first
    await expect.poll(() => swCacheKeys(page, SHELL_CACHE_NAME), { message: "A's shell cache emptied by sign-out" }).toEqual([])

    // B signs in (the OAuth hop is replaced by B's session cookies) and lands on the dashboard online.
    await switchAccount(context, 'b')
    await page.goto(net.url('/dashboard'))
    await expect(page).not.toHaveURL(/\/login/)
    await waitForIdentity(page, B())

    // Offline hub: B has no shell of their own yet, and A's is gone: every form row asks for signal.
    await goOffline(context, net)
    await page.goto(net.url('/offline'))
    const uirRow = page.getByRole('link', { name: /File an incident report/ })
    await expect(uirRow).toBeVisible()
    await expect(uirRow).toContainText('Needs signal')

    // Back online, B opens the form once (stores B's own shell), then loses signal again.
    await leaveErrorPage(page)
    await goOnline(context, net)
    await openFormOnline(page, net, UIR_PATH, B())
    await waitForCachedShell(page, SHELL_CACHE_NAME, UIR_PATH)
    await goOffline(context, net)
    await page.goto(net.url(UIR_PATH))
    await expect(openShell(page, B())).toBeVisible()
    await expect(page.locator(MAIN_FORM).first()).toBeVisible()
    await fillUir(page, 'E2E-1 synthetic what')
    await submitUir(page)
    await expect(page.getByText('Saved on this phone.')).toBeVisible()

    const queue = await readQueue(page)
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({ userId: B(), status: 'pending' })
  })

  // 1b: the live bug in a browser. A opened the form and typed; the shell stayed in the cache (hygiene "failed": the account
  // was switched without the menu). B, offline, navigates to it. Looped over EVERY cold-open path (11 at the time of writing).
  // Guard forms are opened for real by guard A. The SA and supervisor forms cannot be opened by a guard (their pages redirect),
  // so for those paths the cached document is A's UIR shell stored under the other path: the service worker and the gate are
  // exercised for real, but the per-page <ShellOwnerGate> wrap of those pages is held by the ratchet unit test (Task 14).
  for (const form of COLD_OPEN_FORMS) {
    test(`1b. A's shell still cached (hygiene failed): B offline at ${form.path} -> refusal, no draft text, nothing enqueued`, async ({ page, context, net }) => {
      await disableShellWarmer(context)
      const marker = `E2E-1B-DRAFT-${form.path.replace(/\W+/g, '-')}`
      const realForm = form.portal === 'guard'
      const source = realForm ? form.path : UIR_PATH

      await startAsA(page, net)
      await openFormOnline(page, net, source, A())
      await waitForCachedShell(page, SHELL_CACHE_NAME, source)

      // A types a draft into the first text area the form has (when it has one) and the draft reaches localStorage.
      const typed = (await page.locator('form textarea:visible').count()) > 0
      if (typed) {
        await page.locator('form textarea:visible').first().fill(marker)
        const saved = await expect
          .poll(() => page.evaluate((m) => Object.keys(localStorage).some((k) => k.startsWith('ew:draft:v1:') && (localStorage.getItem(k) ?? '').includes(m)), marker), { timeout: 10_000 })
          .toBe(true)
          .then(() => true, () => false)
        if (!saved) test.info().annotations.push({ type: 'note', description: `draft text did not reach localStorage on ${source}; the typed text is still in the page that was left` })
      }

      if (!realForm) {
        await page.evaluate(
          async ({ uir, path, cacheName }) => {
            const html = await (await fetch(uir, { credentials: 'same-origin' })).text()
            const cache = await caches.open(cacheName)
            await cache.delete(path)
            await cache.put(new Request(path), new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }))
          },
          { uir: UIR_PATH, path: form.path, cacheName: SHELL_CACHE_NAME },
        )
        await waitForCachedShell(page, SHELL_CACHE_NAME, form.path)
      }

      // Leave the page BEFORE swapping the cookie so no app code of A's page runs against B's cookie (it could tidy).
      await page.goto('about:blank')
      await switchAccount(context, 'b')
      await goOffline(context, net)
      await page.goto(net.url(form.path))

      await expect(page.getByText(REFUSAL_TEXT)).toBeVisible()
      await expect(page.locator(MAIN_FORM)).toHaveCount(0)
      await expect(page.locator('[data-shell-owner]')).toHaveCount(0)
      await expect(page.locator('body')).not.toContainText(marker)
      // The page chrome around the refusal names nobody either (owner decision 2026-11-11): the cached sidebar's
      // account menu was rendered for A, and its name, email and roles stay hidden under B's cookie.
      for (const menu of await page.locator('[data-account-menu]').all()) {
        await expect(menu).toHaveAttribute('data-account-identity', 'hidden')
      }
      await expect(page.locator('body')).not.toContainText(A_NAME)
      expect(await readQueue(page)).toEqual([])
    })
  }

  test("1c. A's failed queue item, B on the hub: no label, no Discard, count line only", async ({ page, context, net }) => {
    await startAsA(page, net)
    await seedQueueItem(page, { id: 'e2e-1c-item', userId: A(), status: 'failed', label: 'UIR — SYNTH-1C-LABEL', lastError: 'SYNTH-1C-ERROR' })

    await page.goto('about:blank')
    await switchAccount(context, 'b')
    await page.goto(net.url('/offline'))

    await expect(page.getByText(ANOTHER_ACCOUNT_LINE)).toBeVisible()
    await expect(page.getByText('SYNTH-1C-LABEL')).toHaveCount(0)
    await expect(page.getByText('SYNTH-1C-ERROR')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Discard' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
    const queue = await readQueue(page)
    expect(queue).toHaveLength(1) // never deleted
    expect(queue[0]).toMatchObject({ id: 'e2e-1c-item', userId: A(), status: 'failed' })
  })

  test('4. two tabs: tab 2 on the hub closes when tab 1 signs out, and stays closed while the sign-out request is held open', async ({ page, context, net }) => {
    await startAsA(page, net)
    // A failed (not pending) item, so Sign out does not stop to ask about reports waiting to send.
    await seedQueueItem(page, { id: 'e2e-4-item', userId: A(), status: 'failed', label: 'UIR — SYNTH-4-LABEL', lastError: 'SYNTH-4-ERROR' })

    const tab2 = await context.newPage()
    await tab2.goto(net.url('/offline'))
    await expect(tab2.getByText('UIR — SYNTH-4-LABEL')).toBeVisible()
    await expect(tab2.getByRole('heading', { name: 'Where to report' })).toBeVisible()

    // Hold the sign-out server action (the only Next action tab 1 sends from here) before the app has seen it.
    const hold = net.hold((r) => r.method === 'POST' && 'next-action' in r.headers, { at: 'request' })
    await page.locator('[data-account-menu] summary').click()
    await page.locator('[data-account-menu]').getByRole('button', { name: 'Sign out', exact: true }).click()
    await hold.captured

    // The cookie is still A's, yet tab 2 has closed: the sign-out latch alone does it.
    await expect(tab2.getByText('UIR — SYNTH-4-LABEL')).toHaveCount(0)
    await expect(tab2.getByText(ANOTHER_ACCOUNT_LINE)).toBeVisible()
    await expect(tab2.getByRole('heading', { name: 'Where to report' })).toHaveCount(0)

    // Re-read the cookie in tab 2 the ways a real tab does, and give the re-check time to (wrongly) reopen. A closed
    // state is a negative claim: it needs a fixed window, in-page so it is not charged to the test's own timers.
    await nudgeSessionReads(tab2)
    await tab2.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1000)))
    await expect(tab2.getByText('UIR — SYNTH-4-LABEL')).toHaveCount(0)
    await expect(tab2.getByRole('heading', { name: 'Where to report' })).toHaveCount(0)

    hold.release()
    await page.waitForURL(/\/login/, { timeout: 30_000 })
  })

  test("5. delayed identity answer for A, released after B signs in: IDB meta.identity.userId is B", async ({ page, context, net }) => {
    // Two pages in one context (Fable F15): sign-in is a full navigation, so in ONE tab the held request would die with the
    // document. Page 1 asks for A's identity and the answer is held; page 2 becomes B; then page 1's answer arrives.
    await startAsA(page, net)

    const hold = net.hold((r) => r.url.startsWith('/api/offline/identity'), { at: 'response' })
    await page.evaluate(() => window.dispatchEvent(new Event('online'))) // the seeder's forced refresh
    await hold.captured // the app answered with A's identity, the browser has not got it yet

    await switchAccount(context, 'b')
    const page2 = await context.newPage()
    await page2.goto(net.url('/dashboard'))
    await waitForIdentity(page2, B())

    hold.release()
    await hold.done
    // Negative claim (A's identity never lands): give the page's seed commit time to run, in-page.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1000)))
    expect(await identityUserId(page2)).toBe(B())
  })

  test('6. cookie made unreadable in a signed-in offline tab: form and hub cards closed; queue empty', async ({ page, context, net }) => {
    await startAsA(page, net)
    await seedQueueItem(page, { id: 'e2e-6-item', userId: A(), status: 'pending', label: 'UIR — SYNTH-6-LABEL' })
    await openFormOnline(page, net, UIR_PATH, A())
    await waitForCachedShell(page, SHELL_CACHE_NAME, UIR_PATH)
    await goOffline(context, net)

    await corruptSessionCookie(context) // present, but no decoder can read it -> `unknown`, which admits nothing
    await nudgeSessionReads(page)
    await expect(page.getByText(REFUSAL_TEXT)).toBeVisible()
    await expect(page.locator(`${MAIN_FORM}:visible`)).toHaveCount(0)

    await page.goto(net.url('/offline'))
    await expect(page.getByText(ANOTHER_ACCOUNT_LINE)).toBeVisible()
    await expect(page.getByText('UIR — SYNTH-6-LABEL')).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Where to report' })).toHaveCount(0)
    expect(await readQueue(page)).toHaveLength(1) // closed to the viewer, never deleted
  })
})

// ── Saved Guard Guide (#2428), spec scenario 6 and the deactivation case ───────────────────────────────────────────
const GUIDE_URL_PREFIX = '/dashboard/reports/guard/guide'
const NO_SAVED_GUIDE = "The guide isn't saved on this phone yet."

async function waitForGuideRow(page: Page, userId: string): Promise<void> {
  await expect.poll(async () => (await savedGuideSections(page, userId))?.length ?? 0, { timeout: 60_000, message: 'the guide copy is saved' }).toBeGreaterThan(0)
}

test.describe('saved guide (guard A)', () => {
  // 403 = the switch is off / the account is inactive / access was revoked; 404 = the rollback rehearsal (the route is gone).
  for (const status of [403, 404]) {
    test(`6. guide denied (${status}) while a reader is open: the copy goes everywhere, reporting is unaffected`, async ({ page, context, net }) => {
      const marker = `E2E-6-${status}-${process.pid}-${Date.now()}`
      try {
        await startAsA(page, net)
        await openFormOnline(page, net, UIR_PATH, A())
        await waitForCachedShell(page, SHELL_CACHE_NAME, UIR_PATH)
        await waitForGuideRow(page, A())

        // An OLD tab left open on the reader, and the real reader in the tab under test.
        const oldTab = await context.newPage()
        await oldTab.goto(net.url('/offline/guide'))
        await expect(oldTab.getByText(/Offline copy · updated/)).toBeVisible()
        await page.goto(net.url('/offline/guide'))
        await expect(page.getByText(/Offline copy · updated/)).toBeVisible()
        await seedQueueItem(page, { id: `e2e-6-item-${status}`, userId: A(), status: 'pending', label: 'UIR — SYNTH-6-LABEL', waitingInBackoff: true })

        const identityBefore = await readMeta(page, 'identity')
        const ownerBefore = await readMeta(page, 'dataOwner')
        const shellKeysBefore = await swCacheKeys(page, SHELL_CACHE_NAME)

        const stub = net.stub((m) => m.url.includes('/api/offline/guard-guide'), { status, body: '{"error":"unavailable"}' })
        await page.evaluate(() => window.dispatchEvent(new Event('online')))

        await expect.poll(() => stub.count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
        await expect(page.getByText(NO_SAVED_GUIDE)).toBeVisible()
        await expect(oldTab.getByText(NO_SAVED_GUIDE)).toBeVisible() // the old tab closes through the deny notice
        expect(await readMeta(page, 'guide')).toBeNull()
        expect(await readMeta(page, 'guide:checked')).toBeNull()
        expect(await readMeta(page, 'identity')).toEqual(identityBefore)
        expect(await readMeta(page, 'dataOwner')).toEqual(ownerBefore)
        expect(await swCacheKeys(page, SHELL_CACHE_NAME)).toEqual(shellKeysBefore)
        expect(await readQueue(page)).toHaveLength(1) // the report waiting to send is untouched

        // A freshly loaded dashboard document empties too, and reporting still works offline.
        const fresh = await context.newPage()
        await fresh.goto(net.url('/dashboard'))
        await expect.poll(async () => await readMeta(fresh, 'guide'), { timeout: 30_000 }).toBeNull()

        await goOffline(context, net)
        await page.goto(net.url(UIR_PATH))
        await expect(openShell(page, A())).toBeVisible()
        await fillUir(page, marker)
        await submitUir(page)
        await expect(page.getByText('Saved on this phone.')).toBeVisible()
        expect((await readQueue(page)).length).toBeGreaterThanOrEqual(2)
      } finally {
        await deleteFiledUirs(marker)
      }
    })
  }

  // Catches: the copy outliving a deactivation because the seeder never mounted (middleware sends the user to /pending, never the dashboard layout).
  test('guide deactivated: a deactivated account loses its saved copy on /pending', async ({ page, context, net }) => {
    await disableShellWarmer(context)
    await startAsA(page, net)
    await waitForGuideRow(page, A())
    const previous = await setProfileStatus(A(), 'inactive')
    try {
      await context.clearCookies({ name: PROFILE_COOKIE_NAME }) // let the dashboard verdict cookie expire
      await page.goto(net.url('/dashboard')) // redirected to /pending, where the seeder revalidates
      await expect(page).toHaveURL(/\/pending/)
      await expect.poll(async () => await readMeta(page, 'guide'), { timeout: 30_000 }).toBeNull()
      await goOffline(context, net)
      await page.goto(net.url(GUIDE_URL_PREFIX))
      await expect(page.getByText(NO_SAVED_GUIDE)).toBeVisible()
    } finally {
      await setProfileStatus(A(), previous ?? 'active')
    }
  })
})

test.describe('offline reporting', () => {
  test('7. ordinary offline reporting end to end (file offline, reconnect, replay)', async ({ page, context, net }) => {
    const marker = `E2E-7-${process.pid}-${Date.now()}`
    try {
      await startAsA(page, net)
      await openFormOnline(page, net, UIR_PATH, A())
      await waitForCachedShell(page, SHELL_CACHE_NAME, UIR_PATH)

      await goOffline(context, net)
      await page.goto(net.url(UIR_PATH))
      await expect(openShell(page, A())).toBeVisible()
      await fillUir(page, marker)
      await submitUir(page)
      await expect(page.getByText('Saved on this phone.')).toBeVisible()
      const queued = await readQueue(page)
      expect(queued).toHaveLength(1)
      expect(queued[0]).toMatchObject({ userId: A(), status: 'pending' })
      expect(await filedUirs(marker)).toEqual([])

      await goOnline(context, net) // the `online` event wakes the runner of this page
      await expect.poll(() => filedUirs(marker), { timeout: 60_000, message: 'the queued UIR reaches the server' }).toHaveLength(1)
      expect((await filedUirs(marker))[0].submitted_by).toBe(A())
      await expect.poll(async () => (await readQueue(page)).length, { timeout: 30_000 }).toBe(0)
    } finally {
      await deleteFiledUirs(marker)
    }
  })

  test("7b. stale page cannot replay A's item under B (Fable F1)", async ({ page, context, net }) => {
    const marker = `E2E-7B-${process.pid}-${Date.now()}`
    try {
      await startAsA(page, net)
      await openFormOnline(page, net, UIR_PATH, A())
      await waitForCachedShell(page, SHELL_CACHE_NAME, UIR_PATH)
      const page2 = await context.newPage()
      await page2.goto(net.url('/dashboard'))

      await goOffline(context, net)
      await page.goto(net.url(UIR_PATH))
      await expect(openShell(page, A())).toBeVisible()
      await fillUir(page, marker)
      await submitUir(page)
      await expect(page.getByText('Saved on this phone.')).toBeVisible()
      expect(await readQueue(page)).toHaveLength(1)

      // Page 2's window switches the account (cookies are shared); page 1 still believes it is A's.
      await switchAccount(context, 'b')
      await goOnline(context, net)
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      // Negative claim (nothing is sent): a fixed in-page window for the runner to (wrongly) act in.
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 3000)))
      expect(await filedUirs(marker)).toEqual([])
      const still = await readQueue(page)
      expect(still).toHaveLength(1)
      expect(still[0]).toMatchObject({ userId: A(), status: 'pending' })

      // Control: the runner is alive. Under A again the very same item goes out, filed as A.
      await switchAccount(context, 'a')
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await expect.poll(() => filedUirs(marker), { timeout: 60_000 }).toHaveLength(1)
      expect((await filedUirs(marker))[0].submitted_by).toBe(A())
    } finally {
      await deleteFiledUirs(marker)
    }
  })
})

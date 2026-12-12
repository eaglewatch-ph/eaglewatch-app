import { expect, type Page } from '../fixtures/test'
import { COLD_OPEN_FORMS, SHELL_CACHE_NAME, type ColdOpenForm } from '../../lib/offline/cold-open-forms'
import {
  REFUSAL_TEXT,
  activateSw,
  disableShellWarmer,
  goOffline,
  guardUserId,
  leaveErrorPage,
  MAIN_FORM,
  offlineTest as test,
  goOnline,
  openFormOnline,
  portalUserId,
  readQueue,
  savedGuideSections,
  switchAccount,
  usePortalAccountWithGuardB,
  waitForCachedShell,
  waitForIdentity,
  type PortalKey,
} from './helpers'

// Scenario 1b of shared-phone.spec.ts proves the service worker and the gate for the SA and supervisor paths with a STAND-IN:
// guard A's UIR document stored under each path, because a guard cannot open those pages. This file closes the gap it names:
// a REAL Security Assistant and a REAL supervisor (the seeded accounts every other spec signs in with) open their own
// cold-open forms online, so the shell the service worker caches is the page's own <ShellOwnerGate> output, stamped for them.
// Then offline guard B takes the phone (a cookie swap: no menu, no tidy-up) and opens that cached path offline.
//
// Needs a production build with the service worker (E2E_SERVER=start), the seeded SA (E2E_TEST_SA_EMAIL + E2E_TEST_SA_ID), the
// seeded supervisor (E2E_TEST_SUPERVISOR_EMAIL + E2E_TEST_SUPERVISOR_ID) and offline guard B; each describe skips cleanly
// without its account. Nothing here writes a row: the forms are opened and typed into, never submitted.

// Full names seed-db.mjs gives the two accounts: the page chrome under guard B must never show them.
const OWNER_NAME: Record<PortalKey, string> = {
  sa: 'E2E Security Assistant',
  supervisor: 'E2E Supervisor',
}

const portalOf = (form: ColdOpenForm): PortalKey | null => {
  if (form.portal === 'sa') return 'sa'
  if (form.portal === 'supervisor') return 'supervisor'
  return null // guard forms: shared-phone.spec.ts 1b opens those for real
}

// A new portal in COLD_OPEN_FORMS must get an account here (or a deliberate exclusion), not silently go uncovered.
for (const form of COLD_OPEN_FORMS) {
  if (form.portal !== 'guard' && portalOf(form) === null) throw new Error(`shared-phone-portals.spec.ts has no account for portal '${form.portal}' (${form.path})`)
}

// The supervisor's daily-report forms are parameterized: ?det=<a detachment they supervise>. seed-db.mjs links the supervisor
// to the seeded province detachment (linkSupervisors), whose id test-env.sh exports; the page's own access check
// (access.detachmentIds.includes(det)) then lets them in.
const SUPERVISOR_DET = process.env.E2E_TEST_DETACHMENT_ID ?? ''

function openUrl(form: ColdOpenForm): string {
  return form.parameterized ? `${form.path}?det=${SUPERVISOR_DET}` : form.path
}

async function startAs(page: Page, net: { url(p: string): string }, who: PortalKey): Promise<void> {
  await page.goto(net.url('/dashboard')) // the dashboard layout seeds the offline identity for every SA / supervisor
  await activateSw(page)
  await waitForIdentity(page, portalUserId(who))
}

for (const who of ['sa', 'supervisor'] as const) {
  const forms = COLD_OPEN_FORMS.filter((f) => portalOf(f) === who)

  test.describe(`shared phone: a real ${who === 'sa' ? 'Security Assistant' : 'supervisor'}'s own shells`, () => {
    usePortalAccountWithGuardB(test, who)
    test.skip(who === 'supervisor' && !SUPERVISOR_DET, 'Needs E2E_TEST_DETACHMENT_ID (the detachment the seeded supervisor supervises).')

    for (const form of forms) {
      test(`1d. ${who} opened ${form.path} (shell cached); guard B offline there -> refusal, no draft text, no name, nothing enqueued`, async ({ page, context, net }) => {
        await disableShellWarmer(context)
        const url = openUrl(form)
        const owner = portalUserId(who)
        const marker = `E2E-1D-DRAFT-${form.path.replace(/\W+/g, '-')}`

        await startAs(page, net, who)
        // The real page, opened by its real owner: the gate is open for them and the form is on screen.
        await openFormOnline(page, net, url, owner)
        await waitForCachedShell(page, SHELL_CACHE_NAME, form.path)

        // The owner types a draft into the first text area the form has (when it has one).
        const typed = (await page.locator('form textarea:visible').count()) > 0
        if (typed) {
          await page.locator('form textarea:visible').first().fill(marker)
          const saved = await expect
            .poll(() => page.evaluate((m) => Object.keys(localStorage).some((k) => k.startsWith('ew:draft:v1:') && (localStorage.getItem(k) ?? '').includes(m)), marker), { timeout: 10_000 })
            .toBe(true)
            .then(() => true, () => false)
          if (!saved) test.info().annotations.push({ type: 'note', description: `draft text did not reach localStorage on ${form.path}; the typed text is still in the page that was left` })
        }

        // Leave the page BEFORE swapping the cookie so no app code of the owner's page runs against B's cookie (it could tidy).
        await page.goto('about:blank')
        await switchAccount(context, 'b')
        await goOffline(context, net)
        await page.goto(net.url(url))

        await expect(page.getByText(REFUSAL_TEXT)).toBeVisible()
        await expect(page.locator(MAIN_FORM)).toHaveCount(0)
        await expect(page.locator('[data-shell-owner]')).toHaveCount(0)
        await expect(page.locator('body')).not.toContainText(marker)
        // The chrome around the refusal names nobody either: the cached sidebar's account menu was rendered for the owner.
        for (const menu of await page.locator('[data-account-menu]').all()) {
          await expect(menu).toHaveAttribute('data-account-identity', 'hidden')
        }
        await expect(page.locator('body')).not.toContainText(OWNER_NAME[who])
        expect(await readQueue(page)).toEqual([])
      })
    }
  })
}

// ── Saved Guard Guide (#2428), spec scenarios 1 and 2 ───────────────────────────────────────────────────────────────
// Needs GUARD_GUIDE_ENABLED=true (e2e/fixtures/test-env.sh) and the same production build + accounts as the rest of this file.
const GUIDE = '/dashboard/reports/guard/guide'
// A sentence that appears ONLY in the supervisor guide's body text (not a heading: Beyond12Form renders the heading phrase).
const GUIDE_ONLY_SENTENCE = 'You may use a new SIM card to report confidential information without revealing who you are.'

async function waitForSavedGuide(page: Page, userId: string): Promise<{ id: string; title: string }[]> {
  await expect.poll(async () => (await savedGuideSections(page, userId))?.length ?? 0, { timeout: 60_000, message: 'the guide copy is saved' }).toBeGreaterThan(0)
  return (await savedGuideSections(page, userId))!
}

/** Every Cache Storage key, and the cache entries whose text body contains `needle`. */
async function scanCaches(page: Page, needle: string): Promise<{ keys: string[]; bodiesWithNeedle: string[] }> {
  return page.evaluate(async (n) => {
    const keys: string[] = []
    const bodiesWithNeedle: string[] = []
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const req of await cache.keys()) {
        keys.push(req.url)
        const res = await cache.match(req)
        const type = res?.headers.get('content-type') ?? ''
        if (res && /text|json|javascript/.test(type) && (await res.clone().text()).includes(n)) bodiesWithNeedle.push(req.url)
      }
    }
    return { keys, bodiesWithNeedle }
  }, needle)
}

test.describe('saved guide', () => {
  usePortalAccountWithGuardB(test, 'supervisor')

  test("1. supervisor cold start: a never-visited section opens offline from the saved copy; nothing of the guide is in any cache", async ({ page, context, net }) => {
    await disableShellWarmer(context)
    await startAs(page, net, 'supervisor')
    const sections = await waitForSavedGuide(page, portalUserId('supervisor'))
    const beyond12 = sections.find((s) => s.id === 'sup-beyond-12')
    expect(beyond12, 'the supervisor copy holds the supervisor sections').toBeTruthy()

    await page.goto(net.url(`${GUIDE}/contacts`)) // ONE section opened online; the other is never loaded by the browser
    await goOffline(context, net)

    const fresh = await context.newPage()
    await fresh.goto(net.url(`${GUIDE}/sup-beyond-12`))
    await expect(fresh.getByText(/Offline copy · updated/)).toBeVisible()
    // exact: the section also holds an appLink block heading "Beyond 12 hours report" (case-insensitive match = 2 elements).
    await expect(fresh.getByRole('heading', { name: beyond12!.title, exact: true })).toBeVisible()
    await fresh.reload()
    await expect(fresh.getByRole('heading', { name: beyond12!.title, exact: true })).toBeVisible()

    // The guide fallback must not hijack an unrelated offline navigation (the generic /offline page still answers it).
    await fresh.goto(net.url('/dashboard/reports/guard'))
    await expect(fresh.getByRole('heading', { name: "You're offline" })).toBeVisible()

    // Scenario 5 folded in: no guide URL, no route, no guide body text, no directory number in any cache or the precached shell.
    const scan = await scanCaches(fresh, GUIDE_ONLY_SENTENCE)
    expect(scan.keys.filter((k) => k.includes('/guard/guide') || k.includes('/api/offline/guard-guide'))).toEqual([])
    expect(scan.bodiesWithNeedle).toEqual([])
    const shell = await fresh.evaluate(async () => {
      const res = await fetch('/offline/guide')
      return res.ok ? await res.text() : ''
    })
    expect(shell).not.toContain(GUIDE_ONLY_SENTENCE)
    expect(shell).not.toContain('tel:')
  })

  test("2. account switch: guard B never sees the supervisor's copy, before or after B's own copy is saved", async ({ page, context, net }) => {
    await disableShellWarmer(context)
    await startAs(page, net, 'supervisor')
    await waitForSavedGuide(page, portalUserId('supervisor'))

    await page.goto('about:blank')
    await switchAccount(context, 'b') // a cookie swap: no menu, no tidy-up, the supervisor's row is still on disk

    // Before B's reseed, offline: the gate (the cookie names B), not a clear, keeps the supervisor's copy from showing.
    await goOffline(context, net)
    await page.goto(net.url(`${GUIDE}/sup-beyond-12`))
    await expect(page.getByText("The guide isn't saved on this phone yet.")).toBeVisible()
    await expect(page.locator('body')).not.toContainText('Offline copy')

    // Online as B: the dashboard layout reseeds, replacing the row with B's own guard-only copy.
    await leaveErrorPage(page)
    await goOnline(context, net)
    await page.goto(net.url('/dashboard'))
    await expect
      .poll(async () => {
        const sections = await savedGuideSections(page, guardUserId('b'))
        return sections !== null && sections.length > 0 && sections.every((s) => !s.id.startsWith('sup-'))
      }, { timeout: 60_000 })
      .toBe(true)

    await goOffline(context, net)
    await page.goto(net.url(`${GUIDE}#sup-beyond-12`))
    await expect(page.getByText(/Offline copy · updated/)).toBeVisible()
    await expect(page.getByText(/isn't in your saved guide/)).toBeVisible() // the same not-found as a bogus id
  })
})

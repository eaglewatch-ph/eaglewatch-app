import { expect } from '../fixtures/test'
import { COLD_OPEN_FORMS, COLD_OPEN_FORM_PATHS, SHELL_CACHE_NAME, visibleColdOpenForms } from '../../lib/offline/cold-open-forms'
import {
  activateSw,
  disableShellWarmer,
  goOffline,
  guardUserId,
  offlineTest as test,
  readMeta,
  swCacheKeys,
  MAIN_FORM,
  useGuard,
  waitForIdentity,
  type OfflineProxy,
  openShell,
} from './helpers'

// Scenario 8 (OD8, plan Task 18): after sign-in the warmer (lib/offline/warm-shells.ts, started by PickerCacheSeeder) stores the
// signed-in user's OWN cold-open form shells without the user ever opening a form; offline, each of them cold-opens; a form the
// user may not open is never fetched or cached; a Save-Data client fetches nothing.

useGuard(test, 'a')

// Same literal as SHELLS_WARMED_META_KEY in lib/offline/warm-shells.ts (not imported: that module needs the app's path aliases).
const SHELLS_WARMED_META_KEY = 'shellsWarmedAt'

const pathnames = (urls: string[]): string[] => urls.map((u) => new URL(u).pathname)

/** The meta `shellsWarmedAt` stamp (ms), or null: written only after a full, failure-free warm. */
async function warmedAt(page: Parameters<typeof readMeta>[0]): Promise<number | null> {
  const row = await readMeta(page, SHELLS_WARMED_META_KEY)
  return typeof row?.value === 'number' ? row.value : null
}

/** The cached identity's roles, as the warmer reads them. */
async function identityRoles(page: Parameters<typeof readMeta>[0]): Promise<string[]> {
  const row = await readMeta(page, 'identity')
  const value = row?.value
  return value && typeof value === 'object' && Array.isArray(value.roles) ? (value.roles as string[]) : []
}

/** Record (without holding) every request the app receives for a cold-open form path. */
function recordFormRequests(net: OfflineProxy): string[] {
  const seen: string[] = []
  net.hold((req) => {
    const p = new URL(req.url, 'http://x').pathname
    if (COLD_OPEN_FORM_PATHS.includes(p)) seen.push(p)
    return false
  }, { once: false })
  return seen
}

test.describe('OD8: the shell warmer', () => {
  test("sign in, never open a form: the guard's own forms are warmed and cold-open offline; a form the guard may not open is not cached", async ({
    page,
    context,
    net,
  }) => {
    const A = guardUserId('a')
    const formRequests = recordFormRequests(net)

    await page.goto(net.url('/dashboard'))
    await activateSw(page)
    await waitForIdentity(page, A)

    // What this guard may open, from the roles the warmer itself reads; everything else must stay out of the cache.
    const roles = await identityRoles(page)
    expect(roles).toContain('guard')
    const own = visibleColdOpenForms(COLD_OPEN_FORMS, roles).filter((f) => !f.parameterized).map((f) => f.path)
    const notOwn = COLD_OPEN_FORM_PATHS.filter((p) => !own.includes(p))
    expect(own.length).toBeGreaterThan(0)
    expect(notOwn.length).toBeGreaterThan(0)

    // Condition, not a sleep: the warmer stamps `shellsWarmedAt` once every planned url was attempted without a failure.
    await expect.poll(() => warmedAt(page), { timeout: 60_000, message: 'the warmer finished (meta.shellsWarmedAt)' }).not.toBeNull()
    await expect
      .poll(async () => pathnames(await swCacheKeys(page, SHELL_CACHE_NAME)).sort(), { timeout: 30_000, message: "the user's own forms are cached" })
      .toEqual([...own].sort())

    // Nothing the guard may not open was requested or stored.
    expect(pathnames(await swCacheKeys(page, SHELL_CACHE_NAME)).filter((p) => notOwn.includes(p))).toEqual([])
    expect(formRequests.filter((p) => notOwn.includes(p))).toEqual([])

    // Offline: each warmed form cold-opens from the cache (the gate admits A, the form is there); nothing reaches the app.
    await goOffline(context, net)
    const forwardedBefore = net.forwarded
    for (const p of own) {
      await page.goto(net.url(p))
      await expect(openShell(page, A), p).toBeVisible()
      await expect(page.locator(MAIN_FORM).first(), p).toBeVisible()
    }
    expect(net.forwarded).toBe(forwardedBefore)
  })

  test('a Save-Data client: the warmer fetches and stores nothing', async ({ page, context, net }) => {
    await disableShellWarmer(context) // navigator.connection = { saveData: true, ... } before any page script
    const A = guardUserId('a')
    const formRequests = recordFormRequests(net)

    await page.goto(net.url('/dashboard'))
    await activateSw(page)
    await waitForIdentity(page, A) // the seeder starts the warmer right after this record is written
    // The warmer has no completion signal when it skips, so wait for the network to go quiet after the seed (condition-based,
    // 500 ms without a request), then assert on what it could have done.
    await page.waitForLoadState('networkidle')
    await expect.poll(() => readMeta(page, 'dataOwner'), { message: 'the account-change tidy settled (the warmer waits for it)' }).not.toBeNull()
    await page.waitForLoadState('networkidle')

    expect(await swCacheKeys(page, SHELL_CACHE_NAME)).toEqual([])
    expect(formRequests).toEqual([])
    expect(await warmedAt(page)).toBeNull()
  })
})

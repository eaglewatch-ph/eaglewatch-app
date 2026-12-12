// e2e/sprint10/swipe-to-act.spec.ts
//
// Sprint 10 PR1 — swipe-to-act smoke tests at mobile viewport (390×844).
//
// Validates that the three admin queue pages that received SwipeActionsRow
// render their mobile cards correctly, and that a left-swipe gesture on the
// seeded Guard Movement and Guard Requests rows reveals their trailing action
// buttons. Guard Movement is NOT populated by the seed: this spec files its own
// pending movement (beforeAll) and removes it (afterAll). Guard Requests uses the
// persistent pending row of seed-db.mjs section 5c. Neither queue skips when its
// card is missing: a missing seeded card fails.
//
// Manpower Deviation is asserted against a seeded unmanned-post fixture
// (e2e/fixtures/seed-db.mjs section 11), so its card case never skips: it
// is also the e2e proof that the IDOF -> detachments embed the page reads
// (lib/unmanned/load-gaps.ts) resolves on a database built from the migrations.
//
// Touch-emulation notes:
//   • `hasTouch: true` sets `'ontouchstart' in window` (satisfies the
//     SwipeActionsRow enabled check alongside `pointer: coarse`).
//   • Chromium with hasTouch also emits `pointer: coarse` in media queries.
//   • The swipe tests dispatch touchstart/touchmove/touchend directly on the
//     row's foreground div (data-testid="swipe-row-foreground", the element
//     SwipeActionsRow attaches its handlers to; the outer [data-card-id] wrapper
//     has none) rather than via page.touchscreen. The move must cross
//     SWIPE_LOCK_THRESHOLD (10px) and snap past SWIPE_SNAP_RATIO (0.4) of
//     revealWidth to open.

import { test, expect, type Locator, type Page } from '../fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from '../fixtures/local-url.mjs'
import { cleanupKbdFixtures, seedKbdGuard, seedMovement } from '../fixtures/seed-movements'

// seed-db.mjs section 5c: the persistent pending guard request the Guard Requests cases assert and swipe.
const SWIPE_FIXTURE_REQUEST_ID = 'e2e0a402-0000-4000-8000-0000000000f1'
const GUARD_MOVEMENT = '/dashboard/admin/deployment/guard-movement'
const GUARD_REQUEST = '/dashboard/admin/deployment/guard-request'

// seed-db.mjs section 11: UNMANNED_DET_NAME and UNMANNED_IDOF_ID. The detachment is a McDonalds branch with an open-ended IDOF line
// authorizing a day-shift guard every day and no DTR rows, so each day of the page's 7-day window is an unmanned-post gap.
const UNMANNED_FIXTURE_NAME = 'E2E Unmanned Post Branch'
const UNMANNED_IDOF_ID = 'e2e0de70-0000-4000-8000-0000000000e5'
const UNMANNED_DET_ID = 'e2e0de70-0000-4000-8000-0000000000f5'
// The page applies the `detachment` filter only when that detachment is in the viewer's scope (page.tsx:370), which keeps the
// fixture's cards on the first page whatever else the shared database holds. With it the page reads in `dets` scope mode
// (page.tsx:380) but still selects the `detachments!detachment_id!inner(client_id)` embed (load-gaps.ts:80), so a missing FK
// still fails here; the default-dashboard test (MANPOWER_ALL) keeps covering `client` mode.
const MANPOWER_UNMANNED = `/dashboard/admin/manhour/manpower-deviation?type=unmanned&detachment=${UNMANNED_DET_ID}`
const MANPOWER_ALL = '/dashboard/admin/manhour/manpower-deviation'

test.describe('Sprint 10 PR1 — swipe-to-act (mobile 390×844)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

  // Spec-owned Guard Movement fixture: the seed (seed-db.mjs) does NOT populate
  // Guard Movement, so this spec files its own pending movement for its own guard
  // and removes both afterwards. The id prefix e2e0e3b3 is unused by other specs.
  // playwright.config.ts runs fullyParallel, so every worker runs this describe's beforeAll/afterAll on its own, at the same
  // time. A shared fixed guard id would let one worker's afterAll (cleanupKbdFixtures deletes every movement for the guard
  // plus the employee) pull the rows out from under another worker's tests. So each worker seeds, and removes, a guard keyed
  // by its parallelIndex (stable among concurrent workers, as queue-keyboard.spec.ts isolates its guards).
  let MOVEMENT_GUARD = { id: '', name: '', code: '' }
  let movementId = ''
  // Guard Requests: the persistent pending row from seed-db.mjs section 5c, searched by its subject guard's name so the card sits
  // on the first page whatever other rows the shared database holds.
  let requestGuardName = ''

  test.beforeAll(async () => {
    const worker = test.info().parallelIndex + 1
    MOVEMENT_GUARD = {
      id: `e2e0e3b3-0000-4000-8000-${String(worker).padStart(12, '0')}`,
      name: `E2E Swipe Gate Guard ${worker}`,
      code: `E2E-SWP-${String(worker).padStart(3, '0')}`,
    }
    await seedKbdGuard(MOVEMENT_GUARD)
    movementId = await seedMovement({
      guardId: MOVEMENT_GUARD.id,
      movementType: 'on_sick_leave',
      createdAt: new Date().toISOString(),
      notes: 'e2e swipe-to-act fixture',
    })

    const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '', process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data, error } = await sb
      .from('guard_requests')
      .select('status, employees!subject_guard_id(full_name)')
      .eq('id', SWIPE_FIXTURE_REQUEST_ID)
      .single()
    expect(error, 'seed-db.mjs section 5c must have created the swipe-gate guard request').toBeNull()
    expect((data as unknown as { status: string }).status).toBe('pending')
    requestGuardName = (data as unknown as { employees: { full_name: string } }).employees.full_name
    expect(requestGuardName).toBeTruthy()
  })

  test.afterAll(async () => { await cleanupKbdFixtures([MOVEMENT_GUARD.id]) })

  // The queue pages fan out many queries server-side; wait for the heading and reload (up to twice) on a transient dev-server 500.
  async function openQueue(page: Page, url: string, name: string): Promise<void> {
    await page.goto(url)
    const heading = page.getByRole('heading', { name, exact: true })
    for (let attempt = 0; ; attempt++) {
      try {
        await expect(heading).toBeVisible({ timeout: 20_000 })
        return
      } catch (e) {
        if (attempt >= 2) throw e
        await page.reload()
      }
    }
  }

  // ── Load-smoke gate ─────────────────────────────────────────────────────
  // Each test opens a queue page and waits for ITS seeded mobile card, found by
  // data-card-id (StatusSection renders it on each card wrapper when isMobile is
  // true, i.e. viewport ≤ md breakpoint). A missing seeded card fails: there is
  // no skip-when-empty, so an empty queue can no longer pass for a working one.
  // These are the HARD gate: if they regress, swipe-to-act is broken for the queue.

  test('Guard Movement queue renders its seeded mobile card', async ({ page }) => {
    await openQueue(page, `${GUARD_MOVEMENT}?q=${encodeURIComponent(MOVEMENT_GUARD.name)}`, 'Guard Movement · Queue')
    await expect(page.locator(`[data-card-id="${movementId}"]`).first()).toBeVisible({ timeout: 15_000 })
  })

  test('Guard Requests queue renders its seeded mobile card', async ({ page }) => {
    await openQueue(page, `${GUARD_REQUEST}?q=${encodeURIComponent(requestGuardName)}`, 'Guard Requests')
    await expect(page.locator(`[data-card-id="${SWIPE_FIXTURE_REQUEST_ID}"]`).first()).toBeVisible({ timeout: 15_000 })
  })

  // ── Manpower Deviation ──────────────────────────────────────────────────
  // No skip: the seeded unmanned-post fixture guarantees a pending card on
  // ?type=unmanned. The bare URL defaults to ?type=all, whose dashboard emits no
  // [data-card-id] (that attribute belongs to the queue StatusSection), so the
  // card case opens the unmanned queue explicitly.
  test('Manpower Deviation queue renders mobile cards', async ({ page }) => {
    await page.goto(MANPOWER_UNMANNED)
    const heading = page.getByRole('heading', { name: 'Manpower Deviation · Unmanned Posts', exact: true })
    for (let attempt = 0; ; attempt++) {
      try {
        await expect(heading).toBeVisible({ timeout: 20_000 })
        break
      } catch (e) {
        if (attempt >= 2) throw e
        await page.reload()
      }
    }
    // The page materializes the fixture's gaps on this very request, then lists them as pending cards.
    const card = page.locator('[data-card-id]').filter({ hasText: UNMANNED_FIXTURE_NAME }).first()
    await expect(card).toBeVisible({ timeout: 20_000 })
  })

  // The default view (type=all) is where a missing IDOF -> detachments relationship first surfaced: its loader embeds the
  // detachment's client on idof_entries, and a PostgREST relationship error lands in the admin error boundary.
  test('Manpower Deviation default dashboard loads without an error', async ({ page }) => {
    await page.goto(MANPOWER_ALL)
    const heading = page.getByRole('heading', { name: 'Manpower Deviation', exact: true })
    for (let attempt = 0; ; attempt++) {
      try {
        await expect(heading).toBeVisible({ timeout: 20_000 })
        break
      } catch (e) {
        if (attempt >= 2) throw e
        await page.reload()
      }
    }
    await expect(page.getByText("Dashboard couldn't load")).toHaveCount(0)
    await expect(page.getByText(/Could not find a relationship/i)).toHaveCount(0)
  })

  // ── Swipe-reveal tests ───────────────────────────────────────────────────
  // The gesture handlers sit on SwipeActionsRow's inner foreground element
  // (swipe-row-foreground), NOT on the outer [data-card-id] wrapper StatusSection
  // renders, so the touch events are dispatched on the seeded row's foreground
  // surface. Order of proof for each queue:
  //   1. wait for the first-use intro peek to settle, then assert the row is closed
  //      (its reveal panel is aria-hidden and the foreground sits flush);
  //   2. swipe left (touchstart / two touchmoves / touchend, as a finger would:
  //      the first move crosses the 10px axis lock, the second the 40% snap);
  //   3. assert THAT row's reveal panel is open and its action can receive a tap.
  // `click({ trial: true })` runs Playwright's actionability checks (visible,
  // stable, enabled, receives pointer events at its centre) without firing the
  // action, so a foreground that failed to slide away (covering the button) fails.

  // Max |foreground offset| (px, relative to the row root) sampled over `ms`.
  async function maxOffsetOver(row: Locator, ms: number): Promise<number> {
    return row.evaluate((root, window_ms) => new Promise<number>((resolve) => {
      const fg = root.querySelector('[data-testid="swipe-row-foreground"]') as HTMLElement
      let max = 0
      const start = performance.now()
      const tick = () => {
        max = Math.max(max, Math.abs(fg.getBoundingClientRect().left - root.getBoundingClientRect().left))
        if (performance.now() - start >= window_ms) resolve(max)
        else setTimeout(tick, 40)
      }
      tick()
    }), ms)
  }

  async function swipeLeftOpensRow(page: Page, cardId: string, actionName: RegExp): Promise<void> {
    const row = page.locator(`[data-card-id="${cardId}"] [data-testid="swipe-row"]`).first()
    // The row is a passthrough until the touch-capability effect runs, so its
    // presence also proves the gesture is enabled for this row.
    await expect(row).toBeVisible({ timeout: 15_000 })
    const foreground = row.getByTestId('swipe-row-foreground')
    const actions = row.getByTestId('swipe-row-actions')

    // Bring the row fully into the viewport BEFORE opening it. SwipeActionsRow closes an open row on any window scroll (spec
    // §2.1), and `toBeVisible()` does not scroll, so on a card below the fold the trial click's own scroll-into-view (and the
    // different scroll alignments Playwright retries with when the click is intercepted) would close the row again and slide
    // the foreground back over the button for the whole test timeout.
    await row.evaluate((el) => el.scrollIntoView({ block: 'center' }))

    // Intro hint: the first eligible row peeks open for ~600ms (PEEK_MS + ANIM_MS) once ever, then closes. Wait until the
    // foreground has stayed flush for longer than that whole window.
    await expect.poll(() => maxOffsetOver(row, 900), { timeout: 15_000 }).toBe(0)
    await expect(actions).toHaveAttribute('aria-hidden', 'true')

    const box = await foreground.boundingBox()
    expect(box, 'the seeded row has a foreground surface to swipe').not.toBeNull()
    const startX = box!.x + box!.width - 20  // near the right edge
    const midX   = startX - 20               // past the 10px axis lock
    const endX   = box!.x + 20               // near the left edge, well past the snap threshold
    const y      = box!.y + box!.height / 2
    const touch = (x: number) => ({ identifier: 0, clientX: x, clientY: y })

    await foreground.dispatchEvent('touchstart', { touches: [touch(startX)], changedTouches: [touch(startX)] })
    await foreground.dispatchEvent('touchmove',  { touches: [touch(midX)],   changedTouches: [touch(midX)] })
    await foreground.dispatchEvent('touchmove',  { touches: [touch(endX)],   changedTouches: [touch(endX)] })
    await foreground.dispatchEvent('touchend',   { touches: [],              changedTouches: [touch(endX)] })

    // THIS row's reveal panel is open (the provider's openId is this row) and its action is clickable.
    await expect(actions).toHaveAttribute('aria-hidden', 'false', { timeout: 5_000 })
    const action = actions.getByRole('button', { name: actionName })
    await expect(action).toBeVisible()
    // aria-hidden flips the instant the provider opens the row, ~200ms (ANIM_MS) before the foreground has finished sliding off the
    // button, and `toBeVisible()` is true throughout (the panel is always laid out behind the card). Wait for the real precondition:
    // the button is the hit-test target at its own centre.
    await expect.poll(() => action.evaluate((btn) => {
      const r = btn.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return hit !== null && btn.contains(hit)
    }), { timeout: 5_000, message: 'the open row\'s action is not covered by the foreground' }).toBe(true)
    await action.click({ trial: true })
  }

  test('swipe-left reveals the Acknowledge action on the seeded Guard Movement row', async ({ page }) => {
    await openQueue(page, `${GUARD_MOVEMENT}?q=${encodeURIComponent(MOVEMENT_GUARD.name)}`, 'Guard Movement · Queue')
    await swipeLeftOpensRow(page, movementId, /^Acknowledge/)
  })

  test('swipe-left reveals the Approve action on the seeded Guard Requests row', async ({ page }) => {
    await openQueue(page, `${GUARD_REQUEST}?q=${encodeURIComponent(requestGuardName)}`, 'Guard Requests')
    await swipeLeftOpensRow(page, SWIPE_FIXTURE_REQUEST_ID, /^Approve/)
  })
})

// The embed the unmanned-post loader (lib/unmanned/load-gaps.ts), the IDOF actions and the paper-trail cron all use, run as the app runs
// it: a signed-in admin through PostgREST with the anon key (so schema cache AND role visibility are both exercised, which catalog tests
// cannot). Fails with PGRST200 when idof_entries has no foreign key to detachments.
test.describe('IDOF -> detachments embed through PostgREST', () => {
  test('idof_entries select with detachments!detachment_id!inner(client_id) returns the fixture row', async () => {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
    expect(isLocalSupabaseUrl(url), 'this check only talks to a local Supabase').toBe(true)
    const supabase = createClient(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '', { auth: { persistSession: false, autoRefreshToken: false } })
    const signIn = await supabase.auth.signInWithPassword({
      email: process.env.E2E_TEST_ADMIN_EMAIL ?? '',
      password: process.env.E2E_TEST_PASSWORD ?? '',
    })
    expect(signIn.error, 'e2e admin sign-in').toBeNull()

    const { data, error } = await supabase
      .from('idof_entries')
      .select('id, detachment_id, detachments!detachment_id!inner(client_id)')
      .eq('id', UNMANNED_IDOF_ID)
    expect(error).toBeNull()
    expect(data).toHaveLength(1)
    const embedded = (data as unknown as { detachments: { client_id: string | null } }[])[0].detachments
    expect(embedded.client_id).toBeTruthy()
  })
})

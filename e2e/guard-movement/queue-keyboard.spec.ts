// e2e/guard-movement/queue-keyboard.spec.ts
//
// Queue keyboard layer (GM Batch E, OOS#9). Locks the post-#262/#272 keyboard
// behavior of the Guard Movement queue:
//   - j / k row navigation, ? help overlay, / search focus
//   - 'a' = TYPE-AWARE primary action: leave → acknowledged,
//     RBTD → approved_back_to_duty, pending loan → borrowed
//   - discipline-case RBTD: keyboard approve is rejected by the funnel with a
//     toast (a written note is required) and the row stays pending
//   - 'f' = flag via FlagWithReasonDialog (reason REQUIRED, → reviewer_notes)
//   - 'c' = cancel via the same dialog (reason optional)
//   - post-refresh stale-map regression (#262 finding 2): a row delivered
//     only by router.refresh() (absent from the initial render) must still
//     dispatch its type-aware primary action — the QueuePageShell `latest`
//     ref is what makes this work; without it the keyboard reads
//     first-render maps, misses the row, and dispatches the default target.
//
// Isolation: every test owns uniquely-named guards ("E2E Kbd …") and narrows
// the queue to them via the server page's ?q= name filter, so parallel
// workers / other specs never affect row order. Cleanup is per-test
// (afterEach) so a finished test never deletes a sibling's rows mid-run.

import { test, expect, type Page } from '../fixtures/test'
import { settleStream } from '../fixtures/nav'
import {
  KBD_IDS,
  seedKbdGuard,
  seedMovement,
  getMovement,
  getEmployee,
  getTransitionAudit,
  cleanupKbdFixtures,
  type KbdGuardInput,
} from '../fixtures/seed-movements'

// Fixed fixture ids — e2e0e3b1 prefix (seed-db.mjs base guards use e2e0e3b0).
const GUARDS = {
  navOne:   { id: 'e2e0e3b1-0000-4000-8000-000000000001', name: 'E2E Kbd Nav One',   code: 'E2E-KBD-001' },
  navTwo:   { id: 'e2e0e3b1-0000-4000-8000-000000000002', name: 'E2E Kbd Nav Two',   code: 'E2E-KBD-002' },
  alpha:    { id: 'e2e0e3b1-0000-4000-8000-000000000003', name: 'E2E Kbd Alpha',     code: 'E2E-KBD-003' },
  bravo:    { id: 'e2e0e3b1-0000-4000-8000-000000000004', name: 'E2E Kbd Bravo',     code: 'E2E-KBD-004' },
  charlie:  { id: 'e2e0e3b1-0000-4000-8000-000000000005', name: 'E2E Kbd Charlie',   code: 'E2E-KBD-005' },
  delta:    { id: 'e2e0e3b1-0000-4000-8000-000000000006', name: 'E2E Kbd Delta',     code: 'E2E-KBD-006' },
  echo:     { id: 'e2e0e3b1-0000-4000-8000-000000000007', name: 'E2E Kbd Echo',      code: 'E2E-KBD-007' },
  foxtrot:  { id: 'e2e0e3b1-0000-4000-8000-000000000008', name: 'E2E Kbd Foxtrot',   code: 'E2E-KBD-008' },
  staleOne: { id: 'e2e0e3b1-0000-4000-8000-000000000009', name: 'E2E Kbd Stale One', code: 'E2E-KBD-009' },
  staleTwo: { id: 'e2e0e3b1-0000-4000-8000-000000000010', name: 'E2E Kbd Stale Two', code: 'E2E-KBD-010' },
} satisfies Record<string, KbdGuardInput>

// .first(): during a dev-server RSC stream/hydration swap the row can
// TRANSIENTLY exist twice in the DOM (old + new tree) — strict mode would
// fail instantly on that flicker. The duplicate settles to one element;
// .first() keeps every assertion retry-safe through the swap.
const row = (page: Page, movementId: string) =>
  page.locator(`tr[data-row-focus="${movementId}"]`).first()

// The focused row carries bg-blue-50 (StatusSection.tsx). Selection also adds
// it, but these tests never enter bulk mode, so the class means "focused".
async function isFocused(page: Page, movementId: string): Promise<boolean> {
  const cls = (await row(page, movementId).getAttribute('class')) ?? ''
  return cls.includes('bg-blue-50')
}

// Walk keyboard focus onto a specific row regardless of current focus state:
// 'k' from no-focus lands on the FIRST row and repeated 'k' walks to the top;
// then 'j' steps down until the target row carries the focus highlight.
async function focusRow(page: Page, movementId: string, maxSteps = 12): Promise<void> {
  await expect(row(page, movementId)).toBeVisible()
  for (let i = 0; i < maxSteps; i++) await page.keyboard.press('k')
  for (let i = 0; i < maxSteps; i++) {
    if (await isFocused(page, movementId)) return
    await page.keyboard.press('j')
  }
  throw new Error(`row ${movementId} never received keyboard focus`)
}

async function gotoQueue(page: Page, q: string): Promise<void> {
  await page.goto(`/dashboard/admin/deployment/guard-movement?q=${encodeURIComponent(q)}`)
  // The queue page fans out ~15 parallel queries server-side — under several
  // local Playwright workers (or a cold CI dev server) the RSC stream can
  // exceed the 5s default expect timeout, so wait generously. The dev server
  // can also transiently 500 with a Turbopack-internal TypeError (no such
  // code path exists in the app) and land on the error boundary — reload up
  // to twice before declaring the page genuinely broken.
  const heading = page.getByRole('heading', { name: 'Guard Movement' })
  for (let attempt = 0; ; attempt++) {
    try {
      await expect(heading).toBeVisible({ timeout: 20_000 })
      // The rows are on screen from the server's HTML a moment before React
      // has hydrated them and attached the key handler; a key pressed in that
      // gap is lost. Wait until the stream is done and every row is hydrated.
      await settleStream(page)
      await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('tr[data-row-focus]')).every((r) => Object.keys(r).some((k) => k.startsWith('__reactProps'))),
      ), { timeout: 20_000 }).toBe(true)
      return
    } catch (e) {
      if (attempt >= 2) throw e
      await page.reload()
    }
  }
}

const hourAgo = () => new Date(Date.now() - 3600_000).toISOString()

test.describe('Guard Movement queue keyboard layer', () => {
  // Per-test fixture registry: each test registers the guards it seeds and
  // afterEach removes ONLY those (worker-local module state; tests within a
  // worker run sequentially, so this never races a sibling test).
  let testGuardIds: string[] = []

  async function guard(g: KbdGuardInput): Promise<KbdGuardInput> {
    await seedKbdGuard(g)
    testGuardIds.push(g.id)
    return g
  }

  test.beforeEach(() => { testGuardIds = [] })
  test.afterEach(async () => { await cleanupKbdFixtures(testGuardIds) })

  test('j/k navigate rows, ? toggles the help overlay, / focuses search', async ({ page }) => {
    await guard(GUARDS.navOne)
    await guard(GUARDS.navTwo)
    // Pending sorts created_at DESC → navOne's (newer) row renders first.
    const newer = await seedMovement({ guardId: GUARDS.navOne.id, movementType: 'on_sick_leave' })
    const older = await seedMovement({
      guardId: GUARDS.navTwo.id, movementType: 'on_sick_leave', createdAt: hourAgo(),
    })

    await gotoQueue(page, 'E2E Kbd Nav')
    await expect(row(page, newer)).toBeVisible()
    await expect(row(page, older)).toBeVisible()

    await page.keyboard.press('j') // no focus → first row
    await expect(row(page, newer)).toHaveClass(/bg-blue-50/)
    await page.keyboard.press('j')
    await expect(row(page, older)).toHaveClass(/bg-blue-50/)
    await expect(row(page, newer)).not.toHaveClass(/bg-blue-50/)
    await page.keyboard.press('k')
    await expect(row(page, newer)).toHaveClass(/bg-blue-50/)

    await page.keyboard.press('?')
    await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeHidden()

    await page.keyboard.press('/')
    await expect(page.getByPlaceholder('Search name or code…')).toBeFocused()
  })

  test("'a' on a pending leave acknowledges it and applies the guard's status", async ({ page }) => {
    await guard(GUARDS.alpha) // status on_duty
    const id = await seedMovement({ guardId: GUARDS.alpha.id, movementType: 'on_sick_leave' })

    await gotoQueue(page, GUARDS.alpha.name)
    await focusRow(page, id)
    await page.keyboard.press('a')

    await expect.poll(async () => (await getMovement(id)).review_status, { timeout: 10_000 })
      .toBe('acknowledged')
    const m = await getMovement(id)
    expect(m.applied_to_status).toBe(true)
    expect(m.prior_status).toBe('on_duty')
    // Poll: the funnel updates the movement row and employees in separate
    // statements — the review_status poll above can land between them.
    await expect.poll(async () => (await getEmployee(GUARDS.alpha.id)).status, { timeout: 10_000 })
      .toBe('on_sick_leave')
    // Poll: the transition-audit insert is also a separate statement after
    // the movement update — it can land a beat after review_status flips.
    await expect.poll(async () => {
      const audit = await getTransitionAudit(id)
      return audit.some((a) => a.from_status === 'pending' && a.to_status === 'acknowledged')
    }, { timeout: 10_000 }).toBe(true)
    // router.refresh() moves the row to the Acknowledged section (its default reviewed_at filter is "today" — just
    // satisfied). That Done section is folded by default, so open it to see the row.
    // The row's own text carries no status word (status = the section it sits
    // in), so the DB polls above are the authoritative assertions here.
    const ackToggle = page.locator('button[aria-controls="section-body-acknowledged"]')
    await expect(ackToggle).toBeVisible({ timeout: 15_000 })
    if ((await ackToggle.getAttribute('aria-expanded')) === 'false') await ackToggle.click()
    await expect(row(page, id)).toBeVisible({ timeout: 15_000 })
  })

  test("'a' on a pending RBTD approves it back to duty (never acknowledges)", async ({ page }) => {
    await guard({ ...GUARDS.bravo, status: 'on_sick_leave' }) // RBTD subject is OUT
    const id = await seedMovement({
      guardId: GUARDS.bravo.id,
      movementType: 'request_back_to_duty',
      rbtdLeaveType: 'on_sick_leave',
      rbtdLeaveStart: '2026-06-01',
      rbtdIsDisciplineCase: false,
    })

    await gotoQueue(page, GUARDS.bravo.name)
    await focusRow(page, id)
    await page.keyboard.press('a')

    await expect.poll(async () => (await getMovement(id)).review_status, { timeout: 10_000 })
      .toBe('approved_back_to_duty')
    // The guard is NOT returned yet — only the later Assignment Order does that.
    expect((await getEmployee(GUARDS.bravo.id)).status).toBe('on_sick_leave')
    const audit = await getTransitionAudit(id)
    expect(audit.some((a) => a.to_status === 'acknowledged')).toBe(false)
  })

  test("'a' on a pending On Duty – Borrowed confirms the loan into borrowed", async ({ page }) => {
    await guard(GUARDS.charlie) // home = province detachment
    const id = await seedMovement({
      guardId: GUARDS.charlie.id,
      movementType: 'on_duty_borrowed',
      borrowedToDetachmentId: KBD_IDS.ncrDetachmentId,
    })

    await gotoQueue(page, GUARDS.charlie.name)
    await focusRow(page, id)
    await page.keyboard.press('a')

    await expect.poll(async () => (await getMovement(id)).review_status, { timeout: 10_000 })
      .toBe('borrowed')
    // The confirm moves the guard to the borrowing detachment. Poll: the
    // employees update is a separate statement after the movement update.
    await expect.poll(async () => (await getEmployee(GUARDS.charlie.id)).detachment_id, { timeout: 10_000 })
      .toBe(KBD_IDS.ncrDetachmentId)
  })

  test("'a' on a discipline-case RBTD is rejected with a toast and stays pending", async ({ page }) => {
    await guard({ ...GUARDS.delta, status: 'on_sick_leave' })
    const id = await seedMovement({
      guardId: GUARDS.delta.id,
      movementType: 'request_back_to_duty',
      rbtdLeaveType: 'on_sick_leave',
      rbtdLeaveStart: '2026-06-01',
      rbtdIsDisciplineCase: true,
    })

    await gotoQueue(page, GUARDS.delta.name)
    await focusRow(page, id)
    await page.keyboard.press('a')

    // The funnel rejects note-less discipline approvals; the keyboard path
    // surfaces the rejection as a toast (Batch A finding 3 + the shell's
    // keyboard-failure toast).
    await expect(
      page.getByText(/discipline case — a written note is required/i),
    ).toBeVisible({ timeout: 10_000 })
    expect((await getMovement(id)).review_status).toBe('pending')
    expect((await getEmployee(GUARDS.delta.id)).status).toBe('on_sick_leave')
  })

  test("'f' flags the focused row through the required-reason dialog", async ({ page }) => {
    await guard(GUARDS.echo)
    const id = await seedMovement({ guardId: GUARDS.echo.id, movementType: 'on_sick_leave' })

    await gotoQueue(page, GUARDS.echo.name)
    await focusRow(page, id)
    await page.keyboard.press('f')

    const dialog = page.getByRole('dialog', { name: /move to flagged/i })
    await expect(dialog).toBeVisible()
    const confirm = dialog.getByRole('button', { name: 'Confirm' })
    await expect(confirm).toBeDisabled() // flag reason is REQUIRED
    await dialog.locator('textarea').fill('E2E keyboard flag reason')
    await confirm.click()

    await expect.poll(async () => (await getMovement(id)).review_status, { timeout: 10_000 })
      .toBe('flagged')
    expect((await getMovement(id)).reviewer_notes).toBe('E2E keyboard flag reason')
    // Flag is an APPLYING state (lateral with acknowledged) — the leave
    // applies. Poll: separate statement from the movement update.
    await expect.poll(async () => (await getEmployee(GUARDS.echo.id)).status, { timeout: 10_000 })
      .toBe('on_sick_leave')
  })

  test("'c' cancels the focused row through the optional-reason dialog", async ({ page }) => {
    await guard(GUARDS.foxtrot)
    const id = await seedMovement({ guardId: GUARDS.foxtrot.id, movementType: 'on_vacation_leave' })

    await gotoQueue(page, GUARDS.foxtrot.name)
    await focusRow(page, id)
    await page.keyboard.press('c')

    const dialog = page.getByRole('dialog', { name: /move to cancelled/i })
    await expect(dialog).toBeVisible()
    const confirm = dialog.getByRole('button', { name: 'Confirm' })
    await expect(confirm).toBeEnabled() // cancel reason is OPTIONAL
    await confirm.click()

    await expect.poll(async () => (await getMovement(id)).review_status, { timeout: 10_000 })
      .toBe('cancelled')
    // A pending row was never applied → the guard is untouched.
    expect((await getEmployee(GUARDS.foxtrot.id)).status).toBe('on_duty')
  })

  test('post-refresh rows still dispatch the type-aware primary action (stale-map regression)', async ({ page }) => {
    await guard(GUARDS.staleOne)
    await guard({ ...GUARDS.staleTwo, status: 'on_sick_leave' })
    const leaveId = await seedMovement({ guardId: GUARDS.staleOne.id, movementType: 'on_sick_leave' })

    // Load the queue BEFORE the RBTD exists — the keyboard layer's listener +
    // row maps are built from this initial payload (the RBTD is not in them).
    await gotoQueue(page, 'E2E Kbd Stale')
    await expect(row(page, leaveId)).toBeVisible()

    const rbtdId = await seedMovement({
      guardId: GUARDS.staleTwo.id,
      movementType: 'request_back_to_duty',
      rbtdLeaveType: 'on_sick_leave',
      rbtdLeaveStart: '2026-06-01',
    })

    // Acknowledge the leave via keyboard → transition → router.refresh().
    // The refreshed payload now ALSO delivers the RBTD row.
    await focusRow(page, leaveId)
    await page.keyboard.press('a')
    await expect.poll(async () => (await getMovement(leaveId)).review_status, { timeout: 10_000 })
      .toBe('acknowledged')
    await expect(row(page, rbtdId)).toBeVisible({ timeout: 15_000 })

    // 'a' on the refresh-delivered RBTD must read the LATEST row maps and
    // dispatch approved_back_to_duty. With stale first-render maps (the #262
    // regression) the row id misses → the shell falls back to the default
    // target → the wrong action is dispatched and this poll fails.
    await focusRow(page, rbtdId)
    await page.keyboard.press('a')
    await expect.poll(async () => (await getMovement(rbtdId)).review_status, { timeout: 10_000 })
      .toBe('approved_back_to_duty')
    const audit = await getTransitionAudit(rbtdId)
    expect(audit.some((a) => a.to_status === 'acknowledged')).toBe(false)
  })
})

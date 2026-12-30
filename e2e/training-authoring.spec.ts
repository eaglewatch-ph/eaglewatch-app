import { test, expect, type Locator, type Page, type Response } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// Inherits the global admin storageState (playwright.config.ts use.storageState).
// Smoke of the Plan-1 Guard Onboarding LMS admin authoring loop:
// create module → add lesson → paste-import exam → publish, plus the
// publish-validation block and the non-admin gate.

const SHOT = (n: string) => ({ path: `/tmp/training-smoke-${n}.png`, fullPage: true })

// Single source for the module titles this spec creates, so the afterAll sweep
// below can't drift from what the tests actually make.
const TITLE_PREFIX = 'E2E Smoke — '

// Same inline service-role helper the sibling training specs use (no shared
// export exists in this repo — see the note in training-dashboard.spec.ts).
// The local-only URL guard matters more here than elsewhere: this one DELETEs.
function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to delete against ${url} — local/preview only.`)
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

// This spec creates modules through the UI, so unlike its siblings it never
// learns their ids — it sweeps by title prefix instead. Deleting the module
// cascades to lessons, exam, completions and cadence overrides (every FK to
// training_modules is ON DELETE CASCADE).
//
// Without this the spec was the one training spec that leaked. Invisible in CI
// (fresh Supabase per run), but it quietly poisons a local stack the moment you
// run the suite twice: the leftover published modules changed what the other
// training specs saw, and six of them failed locally while passing in CI.
// Sweeping by PREFIX rather than by this run's titles also clears residue from
// earlier aborted runs, which is the state that actually bites locally.
test.afterAll(async () => {
  const { error } = await admin().from('training_modules').delete().like('title', `${TITLE_PREFIX}%`)
  if (error) throw new Error(`[e2e] authoring cleanup failed: ${error.message}`)
})

/** Module cards render collapsed; their body (lesson form, exam import, lesson rows) is not in the DOM until opened. */
async function openCard(card: Locator) {
  const toggle = card.locator('button[aria-expanded]').first()
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
}

/**
 * The response of the next server action (a POST carrying Next's `next-action` header). Arm it BEFORE the click that
 * saves; the rejection is pre-handled so a save that repaints on time never leaves an unhandled timeout behind.
 */
function watchSave(page: Page): Promise<Response> {
  const res = page.waitForResponse((r) => r.request().method() === 'POST' && !!r.request().headers()['next-action'], { timeout: 60_000 })
  res.catch(() => {})
  return res
}

/**
 * Waits for a saved change to show on the card. The save's router.refresh() must repaint it: there is no reload
 * fallback. On Next 15.5 about 5% of CI saves never repainted (issue #1535: React lost wake-up, vercel/next.js#98303,
 * fixed in Next 16.3+); this test now fails if that comes back. On a miss it first says whether the save itself answered.
 */
async function expectSaved(step: string, save: Promise<Response>, check: (timeout: number) => Promise<void>) {
  try {
    await check(30_000)
  } catch (err) {
    const res = await save.catch(() => null)
    expect(res?.ok(), `${step}: the save's server action answered ${res?.status() ?? 'nothing'}`).toBe(true)
    throw err
  }
}

test.describe('Training authoring (admin)', () => {
  test('create → add lesson → import exam → publish', async ({ page }) => {
    await page.goto('/dashboard/admin/training')
    await page.waitForLoadState('networkidle')

    // The seeded default curriculum (from the migration) is the one shown in the
    // curriculum picker under the "Training curricula" heading.
    // Generous timeout absorbs the first-hit Turbopack route compile in CI.
    const heading = page.getByRole('heading', { level: 1, name: 'Training curricula' })
    await expect(heading).toBeVisible({ timeout: 30_000 })
    // The picked <option>, not a bare getByText: the name is also in the option list.
    await expect(page.getByLabel('Curriculum', { exact: true }).locator('option:checked')).toContainText('New Guard Onboarding')
    await page.screenshot(SHOT('1-home'))

    // 1) Create a module
    const title = `${TITLE_PREFIX}Orientation ${Date.now()}`
    await page.getByRole('button', { name: 'Add module' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.locator('#m-title').fill(title)
    const created = watchSave(page)
    await page.getByRole('button', { name: 'Create' }).click()

    const card = page.getByTestId('module-card').filter({ hasText: title })
    await expectSaved('create module', created, (timeout) => expect(card).toBeVisible({ timeout }))
    await expect(card).toContainText(/draft/i)
    await expect(card).toContainText(/0 lessons/i)
    await page.screenshot(SHOT('2-module-created'))

    // 2) Add an audio lesson (the default lesson type).
    // Module cards default to COLLAPSED (ModuleEditor.tsx ModuleList: "Cards
    // default to COLLAPSED so the page isn't overwhelming"), and the body —
    // lesson form, exam import, question bank — is behind `{open && …}`, so it
    // isn't in the DOM until the header toggle is clicked. The header itself
    // still shows the title / status / "N lessons" asserted above.
    await openCard(card)

    // GUIDE lesson, not the default audio one. Audio lessons upload a real file
    // to the training-content storage bucket, and that upload is too slow to be
    // reliable on the CI runner — it hung at "Uploading…" with the card still
    // showing "0 lessons" (flaky on one run, hard-failing on the next). The
    // lesson TYPE is incidental to what this test covers (create → lesson →
    // exam → publish), so it shouldn't put a file upload on the critical path.
    await card.getByLabel('Lesson type').selectOption('guide')
    await card.getByLabel('Lesson title').fill('Welcome (guide)')
    await card.getByLabel('Guide text (markdown)').fill('Welcome aboard.')
    const lessonSaved = watchSave(page)
    await card.getByRole('button', { name: 'Add lesson' }).click()
    await expectSaved('add lesson', lessonSaved, (timeout) => expect(card).toContainText(/Welcome \(guide\)/, { timeout }))
    await expect(card).toContainText(/1 lesson(?!s)/i)
    await page.screenshot(SHOT('3-lesson-added'))

    // 3) Paste-import a 1-question exam, 1 question per exam. A first import has no confirm box.
    // Targeted by its own placeholder rather than `.last()` textbox in the card:
    // the card's textbox set changes with the selected lesson type and with
    // fields added over time, so positional selection silently drifts.
    await openCard(card)
    await card.getByPlaceholder(/^Q:/).fill(
      `Q: A guard's primary duty is to...\nA) Detain\n*B) Observe & report\nC) Investigate`,
    )
    // By label, not input[type=number]: a "Refresher interval value" number
    // input was added to the card later, so the bare selector is now ambiguous.
    await card.getByLabel('Questions per exam', { exact: true }).fill('1')
    const examSaved = watchSave(page)
    await card.getByRole('button', { name: 'Import exam' }).click()
    await expectSaved('import exam', examSaved, (timeout) => expect(card).toContainText(/1 question(?!s)/i, { timeout }))
    await page.screenshot(SHOT('4-exam-imported'))

    // 4) Publish — should succeed (1 lesson + 1 question, draw 1)
    const published = watchSave(page)
    await card.getByRole('button', { name: 'Publish' }).click()
    await expectSaved('publish', published, (timeout) => expect(card).toContainText(/published/i, { timeout }))
    await page.screenshot(SHOT('5-published'))
  })

  test('publishing a module with no lessons is blocked by validation', async ({ page }) => {
    await page.goto('/dashboard/admin/training')
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('button', { name: 'Add module' })).toBeVisible({ timeout: 30_000 })
    const title = `${TITLE_PREFIX}Empty ${Date.now()}`
    await page.getByRole('button', { name: 'Add module' }).click()
    await page.locator('#m-title').fill(title)
    const created = watchSave(page)
    await page.getByRole('button', { name: 'Create' }).click()

    const card = page.getByTestId('module-card').filter({ hasText: title })
    await expectSaved('create module', created, (timeout) => expect(card).toBeVisible({ timeout }))
    await card.getByRole('button', { name: 'Publish' }).click()
    // stays draft + shows a validation reason
    await expect(card).toContainText(/draft/i)
    await expect(card).toContainText(/at least one lesson/i)
    await page.screenshot(SHOT('6-publish-blocked'))
  })
})

test.describe('Training authoring gate (non-admin)', () => {
  test.use({ storageState: 'e2e/.auth/supervisor.json' })
  test('a non-admin is redirected away from the training admin page', async ({ page }) => {
    await page.goto('/dashboard/admin/training')
    await expect(page).not.toHaveURL(/\/dashboard\/admin\/training/)
  })
})

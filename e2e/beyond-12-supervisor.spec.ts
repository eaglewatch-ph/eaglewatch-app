// e2e/beyond-12-supervisor.spec.ts
//
// The Beyond 12 hours supervisor form, start to finish (the Guard Guide's night-shift example):
//   1. The supervisor files an INITIAL from the portal: night shift, a recalled guard from ANOTHER detachment found by search.
//      The detail page shows the INITIAL text with "To follow" for what is not known yet, and no Acknowledge button.
//   2. The supervisor completes it as FINAL: the text turns FINAL with `Time Extended: 34 min`; a Final report is on the list.
//   3. A Post Deployment admin acknowledges (Manhour stays pending and is not theirs to press); a Manhour admin acknowledges
//      and the report closes as Acknowledged.
//   4. The supervisor's edit link is gone and the edit page says the report is locked.
//
// Own rows only: the two department admins are created here (auth user + profile) and removed in afterAll together with every
// report of the seeded guard that this file filed. Local stack only (isLocalSupabaseUrl).

import fs from 'fs'
import path from 'path'
import { test, expect, type Page } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { gotoResilient } from './fixtures/nav'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'
import { buildStorageState } from './fixtures/global-setup'

const PORTAL_NEW = '/dashboard/supervisors-portal/daily-reports/beyond-12-hours/new'
const GUARD_ID = process.env.E2E_TEST_GUARD_ID!
const DETACHMENT_ID = process.env.E2E_TEST_DETACHMENT_ID!
const PASSWORD = process.env.E2E_TEST_PASSWORD!
const AUTH_DIR = path.join(__dirname, '.auth')
const STATE = {
  supervisor: path.join(AUTH_DIR, 'supervisor.json'),
  deployment: path.join(AUTH_DIR, 'b12-deployment.json'),
  manhour: path.join(AUTH_DIR, 'b12-manhour.json'),
}
const DEPT_ADMINS = {
  deployment: { id: 'e2e00000-0000-4000-8000-00000000b121', email: 'e2e-b12-deployment@eaglewatch.test', name: 'E2E B12 Deployment Admin' },
  manhour: { id: 'e2e00000-0000-4000-8000-00000000b122', email: 'e2e-b12-manhour@eaglewatch.test', name: 'E2E B12 Manhour Admin' },
} as const

function sb() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) throw new Error(`Refusing to seed against ${url} (local only).`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

async function ensureDeptAdmin(dept: keyof typeof DEPT_ADMINS) {
  const s = sb()
  const a = DEPT_ADMINS[dept]
  const { data: existing } = await s.auth.admin.getUserById(a.id)
  if (existing?.user) await s.auth.admin.updateUserById(a.id, { password: PASSWORD, email_confirm: true })
  else {
    const { error } = await s.auth.admin.createUser({ id: a.id, email: a.email, password: PASSWORD, email_confirm: true })
    if (error) throw new Error(`createUser ${a.email}: ${error.message}`)
  }
  const { error } = await s.from('profiles').upsert(
    { id: a.id, email: a.email, full_name: a.name, roles: ['admin'], admin_classifications: [dept], status: 'active' },
    { onConflict: 'id' },
  )
  if (error) throw new Error(`profile ${a.email}: ${error.message}`)
}

async function clearReports() {
  const s = sb()
  const { error } = await s.from('beyond_12_hours').delete().eq('guard_id', GUARD_ID)
  if (error) throw new Error(`clear beyond_12_hours: ${error.message}`)
}

async function removeDeptAdmins() {
  const s = sb()
  for (const a of Object.values(DEPT_ADMINS)) {
    await s.from('profiles').delete().eq('id', a.id)
    await s.auth.admin.deleteUser(a.id)
  }
}

/** Phone check: the page never scrolls sideways, and every button / link / summary / select inside `scope` is at least 44 px tall. */
async function expectPhoneFit(page: Page, scope: string, shot?: string) {
  const m = await page.evaluate((sel) => {
    const heights = Array.from(document.querySelectorAll(sel)).flatMap((root) =>
      Array.from(root.querySelectorAll('button, a[href], summary, select'))
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => ({ name: (el.textContent || el.getAttribute('aria-label') || el.id || el.tagName).trim().slice(0, 40), h: Math.round(el.getBoundingClientRect().height) })),
    )
    return { scrollWidth: document.scrollingElement!.scrollWidth, heights }
  }, scope)
  const smallest = m.heights.reduce((a, b) => (b.h < a.h ? b : a), { name: '', h: 9999 })
  console.log(`[phone-check] ${scope}: scrollWidth=${m.scrollWidth} smallest=${smallest.h}px (${smallest.name}) of ${m.heights.length}`)
  expect(m.scrollWidth).toBeLessThanOrEqual(390)
  expect(m.heights.length).toBeGreaterThan(0)
  expect(smallest.h, `smallest control: ${smallest.name}`).toBeGreaterThanOrEqual(44)
  if (shot && process.env.B12_SHOTS_DIR) await page.screenshot({ path: path.join(process.env.B12_SHOTS_DIR, shot), fullPage: true })
}

/** The generated text of the open detail page. */
const sentText = (page: Page) => page.getByTestId('send-text-card').locator('pre')

test.describe.serial('Beyond 12 hours: supervisor files Initial, completes Final, both departments acknowledge', () => {
  let reportId = ''

  test.beforeAll(async () => {
    await clearReports()
    await ensureDeptAdmin('deployment')
    await ensureDeptAdmin('manhour')
    fs.mkdirSync(AUTH_DIR, { recursive: true })
    fs.writeFileSync(STATE.deployment, JSON.stringify(await buildStorageState(DEPT_ADMINS.deployment.email)))
    fs.writeFileSync(STATE.manhour, JSON.stringify(await buildStorageState(DEPT_ADMINS.manhour.email)))
  })
  test.afterAll(async () => {
    await clearReports()
    await removeDeptAdmins()
    fs.rmSync(STATE.deployment, { force: true })
    fs.rmSync(STATE.manhour, { force: true })
  })

  test.describe('the supervisor', () => {
    test.use({ storageState: STATE.supervisor, viewport: { width: 390, height: 844 } })

    test('files an Initial with a recalled guard from another detachment', async ({ page }) => {
      await gotoResilient(page, `${PORTAL_NEW}?det=${DETACHMENT_ID}`)
      await expect(page.getByRole('heading', { name: 'Beyond 12 Hours / Unmanned Post' })).toBeVisible()

      await expectPhoneFit(page, 'form.space-y-5', 'b12-form-390.png')
      await page.getByLabel('Extending guard').selectOption(GUARD_ID)
      await page.getByLabel('Night shift').check()
      await page.getByLabel('Post assigned').fill('EDSA Peri. Roving (Sierra-3)')
      await page.getByLabel('Reason').fill('AWOL of the relief guard')
      await page.getByLabel('End time of regular duty', { exact: true }).fill('07:00')
      await page.getByLabel('Time out', { exact: true }).fill('07:34')
      await expect(page.getByText('Time Extended: 34 min')).toBeVisible()

      // Recalled guard: an NCR guard, searched from the province detachment's form.
      await page.getByLabel('Recalled guard', { exact: true }).fill('E2E NCR')
      const hit = page.getByRole('button', { name: /E2E NCR Guard/ })
      await expect(hit).toBeVisible()
      await expect(hit).toContainText('Other detachment')
      await hit.click()
      await expect(page.getByRole('group', { name: 'Recalled guard' })).toContainText('E2E NCR Guard')

      await page.getByRole('button', { name: 'Save as Initial' }).click()
      await page.waitForURL(/\/dashboard\/reports\/beyond-12-hours\/[0-9a-f-]{36}\?sent=1/)
      reportId = page.url().match(/beyond-12-hours\/([0-9a-f-]{36})/)![1]

      await expect(page.getByTestId('stage-badge')).toHaveText('Initial')
      const text = sentText(page)
      await expect(text).toContainText('BEYOND 12 HOURS REPORT (INITIAL)')
      await expect(text).toContainText("Recalled Guard's Name: E2E NCR Guard")
      await expect(text).toContainText('Shift: Night shift')
      await expect(text).toContainText('End Time of Regular Duty: 0700H')
      await expect(text).toContainText('Time Extended: 34 min')
      await expect(text).toContainText('Time In: To follow')
      await expect(text).toContainText('Eligible for Hazard Pay: To follow')
      // The card opens by itself after a save, with a send button per department.
      await expect(page.getByTestId('send-text-card')).toHaveAttribute('open', '')
      await expect(page.getByRole('link', { name: /Send as text to/ })).toHaveCount(2)
      // An Initial cannot be acknowledged yet.
      await expect(page.getByTestId('ack-chips')).toContainText('Waits for Final')
      await expect(page.getByRole('button', { name: /Acknowledge for/ })).toHaveCount(0)
      await expectPhoneFit(page, '[data-testid=send-text-card]', 'b12-sendtext-390.png')
    })

    test('completes it as Final', async ({ page }) => {
      expect(reportId).not.toBe('')
      await gotoResilient(page, `/dashboard/reports/beyond-12-hours/${reportId}`)
      await page.getByRole('link', { name: 'Complete as Final' }).click()
      await expect(page.getByRole('heading', { name: 'Beyond 12 Hours / Unmanned Post' })).toBeVisible()
      // The Initial's values come back; a Final cannot be saved without the recalled guard's clock and the hazard-pay answer.
      await expect(page.getByLabel('Post assigned')).toHaveValue('EDSA Peri. Roving (Sierra-3)')
      await page.getByRole('button', { name: 'Save as Final' }).click()
      await expect(page.getByText('Some details needed for Final are missing')).toBeVisible()

      await page.getByLabel('Time recalled by supervisor', { exact: true }).fill('07:16')
      await page.getByLabel('Time in', { exact: true }).fill('07:34')
      await page.getByLabel('Duty end', { exact: true }).fill('19:00')
      await page.getByLabel('Yes', { exact: true }).check()
      await page.getByRole('button', { name: 'Save as Final' }).click()
      await page.waitForURL(/\/dashboard\/reports\/beyond-12-hours\/[0-9a-f-]{36}\?sent=1/)

      await expect(page.getByTestId('stage-badge')).toHaveText('Final')
      const text = sentText(page)
      await expect(text).toContainText('BEYOND 12 HOURS REPORT (FINAL)')
      await expect(text).toContainText('Time Recalled by Supervisor: 0716H')
      await expect(text).toContainText('Time In: 0734H')
      await expect(text).toContainText('Eligible for Hazard Pay: Yes')
      await expect(text).toContainText('Time Extended: 34 min')
      await expect(text).not.toContainText('To follow')
      await expect(page.getByTestId('ack-chips')).toContainText('Post Deployment Pending')
      await expect(page.getByTestId('ack-chips')).toContainText('Manhour Pending')
      // Still the supervisor's to edit until both departments have acknowledged.
      await expect(page.getByRole('link', { name: 'Edit' })).toBeVisible()
    })
  })

  test.describe('Post Deployment admin', () => {
    test.use({ storageState: STATE.deployment, viewport: { width: 1280, height: 900 } })

    test('acknowledges for Post Deployment only', async ({ page }) => {
      expect(reportId).not.toBe('')
      await gotoResilient(page, `/dashboard/reports/beyond-12-hours/${reportId}`)
      // Holds Post Deployment, not Manhour.
      await expect(page.getByRole('button', { name: 'Acknowledge for Manhour' })).toHaveCount(0)
      await page.getByRole('button', { name: 'Acknowledge for Post Deployment' }).click()
      const chips = page.getByTestId('ack-chips')
      await expect(chips).toContainText(`Post Deployment ✓ ${DEPT_ADMINS.deployment.name}`)
      await expect(chips).toContainText('Manhour Pending')
      await expect(page.getByTestId('stage-badge')).toHaveText('Final')
    })
  })

  test.describe('Manhour admin', () => {
    test.use({ storageState: STATE.manhour, viewport: { width: 1280, height: 900 } })

    test('acknowledges for Manhour and the report is Acknowledged', async ({ page }) => {
      expect(reportId).not.toBe('')
      await gotoResilient(page, `/dashboard/reports/beyond-12-hours/${reportId}`)
      await expect(page.getByRole('button', { name: 'Acknowledge for Post Deployment' })).toHaveCount(0)
      await page.getByRole('button', { name: 'Acknowledge for Manhour' }).click()
      await expect(page.getByTestId('stage-badge')).toHaveText('Acknowledged')
      const chips = page.getByTestId('ack-chips')
      await expect(chips).toContainText(`Manhour ✓ ${DEPT_ADMINS.manhour.name}`)
      await expect(chips).toContainText(`Post Deployment ✓ ${DEPT_ADMINS.deployment.name}`)
    })
  })

  test.describe('the supervisor, after both acknowledged', () => {
    test.use({ storageState: STATE.supervisor, viewport: { width: 390, height: 844 } })

    test('can no longer edit: no edit link, the edit page says it is locked', async ({ page }) => {
      expect(reportId).not.toBe('')
      await gotoResilient(page, `/dashboard/reports/beyond-12-hours/${reportId}`)
      await expect(page.getByTestId('stage-badge')).toHaveText('Acknowledged')
      await expect(page.getByRole('link', { name: 'Edit' })).toHaveCount(0)
      await expect(page.getByRole('link', { name: 'Complete as Final' })).toHaveCount(0)
      await gotoResilient(page, `/dashboard/reports/beyond-12-hours/${reportId}/edit`)
      await expect(page.getByText("This report can't be changed")).toBeVisible()
      await expect(page.getByText('Both departments have acknowledged this report. Ask an admin to reopen it.')).toBeVisible()
    })
  })
})

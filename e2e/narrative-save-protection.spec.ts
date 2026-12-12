// e2e/narrative-save-protection.spec.ts
// PR 1 of AI grammar review (spec §5.2): the narrative save protocol, live for
// everyone with the AI switches off. Seeds one pending UIR under the free
// e2e0a1a1 id prefix with the service-role client and removes it afterwards.
// Uses the default admin storage state from playwright.config.ts.
import { test, expect, type Page } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'
import { settleStream } from './fixtures/nav'

const UIR_ID = 'e2e0a1a1-0000-4000-8000-000000000001'
const ADMIN_USER_ID = process.env.E2E_TEST_ADMIN_USER_ID!
const GUARD_ID = process.env.E2E_TEST_GUARD_ID!
const DETACHMENT_ID = process.env.E2E_TEST_DETACHMENT_ID!
const DETAIL = `/dashboard/reports/securityassistant/uir/${UIR_ID}`
const INCIDENT_PHT = '2026-01-15T10:00:00+08:00'
const STACKED = `/dashboard/reports/securityassistant/uir/guards/${GUARD_ID}/day/2026-01-15`

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}
async function readUir() {
  const { data } = await admin().from('guard_uirs').select('what_text, how_text, reviewer_notes, email_recipients, narrative_rev').eq('id', UIR_ID).single()
  return data!
}
function saveButton(page: Page) {
  return page.locator('form').filter({ has: page.locator('textarea[name="what_text"]') }).getByRole('button', { name: /save/i })
}

test.describe.serial('Narrative save protection', () => {
  test.beforeAll(async () => {
    const sb = admin()
    await sb.from('guard_uirs').delete().eq('id', UIR_ID)
    const { error } = await sb.from('guard_uirs').insert({
      id: UIR_ID, guard_id: GUARD_ID, submitted_by: ADMIN_USER_ID, detachment_id: DETACHMENT_ID,
      incident_date: INCIDENT_PHT, review_status: 'pending',
      // Both review forms gate their Save button behind two native `required`
      // classification controls (IncidentClassificationSelect's risk_category
      // shim + the day-editor's RiskCategorySelect radios). Leaving these null
      // makes the browser's own constraint validation block the submit before
      // it ever reaches the server action, so every save in this spec silently
      // no-ops. `green` / `Tardiness` is a valid pair per
      // types/reports.ts:INCIDENT_TYPES_BY_CATEGORY.
      risk_category: 'green', incident_type: 'Tardiness',
      what_text: 'Original what', how_text: 'Original how', email_recipients: 'ops@example.test',
    })
    if (error) throw new Error(`seed failed: ${error.message}`)
  })
  test.afterAll(async () => { await admin().from('guard_uirs').delete().eq('id', UIR_ID) })

  test('second tab cannot overwrite a newer narrative edit', async ({ page, context }) => {
    const b = await context.newPage()
    await page.goto(DETAIL)
    await b.goto(DETAIL)

    await page.locator('textarea[name="what_text"]').fill('Edited by A')
    await saveButton(page).click()
    await expect.poll(async () => (await readUir()).what_text).toBe('Edited by A')

    await b.locator('textarea[name="what_text"]').fill('Edited by B')
    await saveButton(b).click()
    await expect(b.getByText(/changed since you opened/i)).toBeVisible()
    expect((await readUir()).what_text).toBe('Edited by A')
  })

  test('stale tab saving notes only does not revert the narrative', async ({ page }) => {
    await page.goto(DETAIL)
    // Make the tab stale: a newer narrative edit lands underneath it.
    await admin().from('guard_uirs').update({ what_text: 'Newer text' }).eq('id', UIR_ID)
    await page.locator('textarea[name="reviewer_notes"]').fill('notes only')
    await saveButton(page).click()
    await expect.poll(async () => (await readUir()).reviewer_notes).toBe('notes only')
    expect((await readUir()).what_text).toBe('Newer text')
  })

  test('stacked editor save keeps HOW and email recipients', async ({ page }) => {
    await page.goto(STACKED)
    await page.getByRole('button', { name: /edit/i }).first().click()
    await page.locator(`#who_${UIR_ID}`).fill('Stacked who')
    await page.locator('form').filter({ has: page.locator(`#who_${UIR_ID}`) }).getByRole('button', { name: /save/i }).click()
    // The save really happened …
    await expect.poll(async () => (await admin().from('guard_uirs').select('who_text').eq('id', UIR_ID).single()).data?.who_text).toBe('Stacked who')
    // … and did not touch the columns the stacked editor has no control for.
    const row = await readUir()
    expect(row.how_text).toBe('Original how')
    expect(row.email_recipients).toBe('ops@example.test')
  })

  test('recovery banner lists an old native draft and a stale own draft, each with its own Copy', async ({ page, context }) => {
    const sb = admin()
    // The guard revise page (app/dashboard/reports/guard/uir/[id]/page.tsx)
    // renders GuardUirReviseForm ONLY when review_status === 'for_revision'
    // (isForRevision) — every other status, including 'pending' (this spec's
    // beforeAll seed), falls through to the read-only view, which has no
    // draft-recovery panel at all. isElevated only bypasses the submitted_by
    // filter, not this status gate. Move the fixture to for_revision in the
    // SAME update that bumps the narrative, so a draft written at "rev - 1" is
    // genuinely stale (a fresh insert's rev is forced to 0 by the PR 1
    // trigger, which would make rev:0 look CURRENT, not stale) — and check
    // both writes' `.error` the way every other test in this file does.
    const { error: setupError } = await sb.from('guard_uirs')
      .update({ review_status: 'for_revision', how_text: 'bump for staleness' })
      .eq('id', UIR_ID)
    if (setupError) throw new Error(`fixture setup failed: ${setupError.message}`)
    const { data: row, error: readError } = await sb.from('guard_uirs')
      .select('narrative_rev, review_status').eq('id', UIR_ID).single()
    if (readError) throw new Error(`fixture read failed: ${readError.message}`)
    const { narrative_rev: currentRev, review_status } = row as { narrative_rev: number; review_status: string }
    if (review_status !== 'for_revision') throw new Error(`fixture setup did not stick: review_status is ${review_status}, expected for_revision`)

    // Same key shape as GuardUirReviseForm.tsx: draftKey('guard-uir-revise', userId, uir.id)
    // and its ':narrative' sibling. The guard revise page is reachable by an
    // admin session directly (isElevated bypasses the submitted_by filter in
    // app/dashboard/reports/guard/uir/[id]/page.tsx), and userId there is the
    // VIEWER's own id — so these keys use ADMIN_USER_ID, not the guard's.
    const legacyKey = `ew:draft:v1:guard-uir-revise:${ADMIN_USER_ID}:${UIR_ID}`
    const ownKey = `${legacyKey}:narrative`

    await page.addInitScript(([legacyKey, ownKey, staleRev]) => {
      const now = Date.now()
      window.localStorage.setItem(legacyKey, JSON.stringify({ v: 1, savedAt: now, data: { what_text: 'Legacy native draft text' } }))
      window.localStorage.setItem(ownKey, JSON.stringify({ v: 1, savedAt: now, data: { rev: staleRev, texts: { what_text: 'Stale own draft text' } } }))
    }, [legacyKey, ownKey, currentRev - 1] as const)

    await page.goto(`/dashboard/reports/guard/uir/${UIR_ID}`)
    await settleStream(page)
    // Assert the revise form actually mounted BEFORE trusting the recovery
    // assertions below — otherwise a regression that keeps the page on its
    // read-only branch would still (wrongly) pass on stale locators.
    await expect(page.locator('textarea[name="what_text"]')).toBeVisible()
    await expect(page.getByText('Legacy native draft text')).toBeVisible()
    await expect(page.getByText('Stale own draft text')).toBeVisible()
    await expect(page.getByText('Earlier draft:')).toBeVisible()
    await expect(page.getByText('Later draft:')).toBeVisible()
    // Part 1's review fix gave each Copy button a distinguishing accessible
    // name (aria-label={`Copy ${source label} for ${field label}`}); the
    // visible text is still "Copy". Playwright's getByRole name matching is
    // substring by default, so this still matches both buttons.
    const copyButtons = page.getByRole('button', { name: 'Copy' })
    await expect(copyButtons).toHaveCount(2)

    // Functional assertion, not just presence: clicking Copy must actually
    // copy the right text and confirm via the same toast every other action
    // in this app uses (NarrativeStaleDraft's copyRecoveryText).
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await copyButtons.first().click()
    await expect(page.getByText('Copied')).toBeVisible()
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText())
    expect(clipboardText).toBe('Legacy native draft text')
  })
})

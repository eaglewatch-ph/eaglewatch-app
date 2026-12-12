// e2e/dar-source-of-truth.spec.ts
//
// "The DAR is the source of truth" at a DAR site, end to end as the SUPERVISOR:
//
//   1. the DMC grid shows a DAR/sound-off disagreement (≠), a sound-off suggestion (≈12.0) where
//      no DAR exists yet, the DAR chip + "Open DAR", the "draft not submitted" warning, and no
//      "+ Add Guard";
//   2. Use sound-off amends the DAR and the DTR cell follows;
//   3. Keep DAR leaves the DAR alone and records the decision;
//   4. a suggestion cell leads to the DAR page for that guard and day;
//   5. a direct PostgREST write of hours at an owned date is refused by the DATABASE guard;
//   6. the inbox header counts the real unread/total, not the first 100 rows;
//   7. last (it changes the site): switching DAR off keeps the historical days reachable.
//
// The spec owns a DEDICATED detachment (see ./fixtures/dar-source-seed). Serial, because every
// test builds on the state the one before left.
//
// Run it on a server YOU started from this worktree with the e2e env sourced, after the DAR
// migration (20261008190000) is on the stack:
//   set -a; . e2e/fixtures/test-env.sh; set +a
//   npx playwright test e2e/dar-source-of-truth.spec.ts --project=chromium

import { test, expect } from './fixtures/test'
import type { Locator, Page } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'
import { gotoResilient } from './fixtures/nav'
import {
  DAR_SRC_DETACHMENT_ID, DAR_SRC_DETACHMENT_NAME, DAR_SRC_G1_ENTRY_ID, DAR_SRC_G2_NAME,
  DAR_SRC_NOTIF_READ, DAR_SRC_NOTIF_UNREAD,
  cleanupDarSourceFixture, darSrcAdmin, darSrcDarUrl, darSrcDmcUrl,
  inboxCounts, phtIso, phtMs, readCell, readDar, readHistory, readResolutions, seedDarSourceFixture,
  type DarSrcDates,
} from './fixtures/dar-source-seed'

test.use({ storageState: 'e2e/.auth/supervisor.json' })

// Read without throwing so `playwright test --list` works with no env; seedDarSourceFixture() (beforeAll)
// fails loudly when E2E_TEST_GUARD_ID is missing.
const G1 = process.env.E2E_TEST_GUARD_ID ?? ''
const G1_NAME = process.env.E2E_TEST_GUARD_NAME || 'E2E Test Guard'

/** G1's row on the DMC grid. */
const g1Row = (page: Page): Locator =>
  page.locator('tbody tr').filter({ has: page.getByText(G1_NAME, { exact: true }) })
/** The i-th date cell of a row (column 0 is the guard name; the period's first date is index 0). */
const dateCell = (row: Locator, i: number): Locator => row.locator('td').nth(i + 1)

const ms = (iso: string | null | undefined): number => Date.parse(iso ?? '')

test.describe('DAR is the source of truth', () => {
  test.describe.configure({ mode: 'serial' })

  let dates: DarSrcDates
  let dmcUrl: string

  test.beforeAll(async () => {
    test.setTimeout(180_000)
    dates = await seedDarSourceFixture()
    dmcUrl = darSrcDmcUrl(dates)
  })
  test.afterAll(async () => { await cleanupDarSourceFixture() })

  test('the DMC shows the disagreement, the suggestion, the DAR chip and the draft warning', async ({ page }) => {
    await gotoResilient(page, dmcUrl)
    const row = g1Row(page)
    await expect(row).toHaveCount(1)

    // D: the DAR says 20:00, the sound-off 22:00 -> ≠ (the glyph is aria-hidden; its sr-only text says it).
    await expect(dateCell(row, 0)).toContainText('≠')
    await expect(dateCell(row, 0)).toContainText('DAR and sound-off disagree')
    // D + 1: sounded off, no DAR entry -> the faded suggestion.
    await expect(dateCell(row, 1)).toContainText('≈12.0')

    // The site is marked as DAR-owned, and offers the DAR.
    await expect(page.locator('#main-content').getByTitle(/^Hours come from the DAR from /).first()).toBeVisible()
    const openDar = page.getByRole('link', { name: 'Open DAR' })
    await expect(openDar).toBeVisible()
    await expect(openDar).toHaveAttribute('href', /\/daily-reports\/\d{4}-\d{2}-\d{2}\/dar\?.*det=/)

    // Hours cannot be added by hand at a DAR site (the client pool is non-empty: G2 is on duty here).
    await expect(page.getByRole('button', { name: '+ Add Guard' })).toHaveCount(0)

    // The warning names the guards who sounded off with no DAR: G2's is only a draft.
    const warning = page.getByTestId('dar-warning-box').filter({ visible: true, hasText: 'sounded off with no DAR entry' })
    await expect(warning).toBeVisible()
    await expect(warning.getByRole('listitem').filter({ hasText: DAR_SRC_G2_NAME }))
      .toContainText('(draft not submitted)')
    await expect(warning.getByRole('listitem').filter({ hasText: G1_NAME }))
      .not.toContainText('draft')
  })

  test('Use sound-off amends the DAR and the DTR cell follows', async ({ page }) => {
    const { d } = dates
    await gotoResilient(page, dmcUrl)
    const cell = dateCell(g1Row(page), 0)
    await expect(cell).toContainText('≠')
    await cell.click()

    const dialog = page.getByRole('dialog', { name: G1_NAME })
    await expect(dialog).toBeVisible()
    // DAR out 8:00 pm vs sound-off out 10:00 pm; hours differ too (12 vs 14).
    await expect(dialog.locator('tr[data-field="time_out"]')).toContainText(/0?8:00\s*pm/i)
    await expect(dialog.locator('tr[data-field="time_out"]')).toContainText(/10:00\s*pm/i)
    await expect(dialog.locator('tr[data-field="time_out"]')).toHaveAttribute('data-diff', 'true')
    await expect(dialog.locator('tr[data-field="time_in"]')).not.toHaveAttribute('data-diff', 'true')

    await dialog.getByRole('button', { name: 'Use sound-off', exact: true }).click()
    await expect(page.getByText('DAR amended from the sound-off.')).toBeVisible({ timeout: 20_000 })

    // The observable effects are in the database, not the toast.
    await expect.poll(async () => {
      const dar = await readDar(DAR_SRC_G1_ENTRY_ID)
      return dar ? { out: ms(dar.time_out), state: dar.draft_or_submitted } : null
    }, { timeout: 30_000 }).toEqual({ out: phtMs(d, '22:00'), state: 'amended' })
    await expect.poll(async () => ms((await readCell(G1, d))?.time_out), { timeout: 30_000 })
      .toBe(phtMs(d, '22:00'))
    await expect.poll(async () => (await readResolutions(G1, d)).map((r) => r.choice), { timeout: 30_000 })
      .toEqual(['use_soundoff'])

    // After the refresh the two sides agree and the marker is gone.
    await expect(dialog).toBeHidden({ timeout: 20_000 })
    await expect(dateCell(g1Row(page), 0)).not.toContainText('≠', { timeout: 20_000 })
  })

  test('Keep DAR leaves the DAR alone and records the decision', async ({ page }) => {
    const { d } = dates

    // The DAR is edited behind the app's back to a NEW value (19:00, not the 20:00 the earlier resolution was made against —
    // a resolution is keyed on the DAR+sound-off values it saw, so restoring those exact values would stay resolved by design).
    const { error } = await darSrcAdmin().from('dar_entries')
      .update({ time_out: phtIso(d, '19:00') }).eq('id', DAR_SRC_G1_ENTRY_ID)
    expect(error).toBeNull()
    await expect.poll(async () => ms((await readCell(G1, d))?.time_out), { timeout: 30_000 })
      .toBe(phtMs(d, '19:00'))

    await gotoResilient(page, dmcUrl)
    const cell = dateCell(g1Row(page), 0)
    // A resolution made against the OLD DAR does not hide a new disagreement.
    await expect(cell).toContainText('≠')

    const darBefore = await readDar(DAR_SRC_G1_ENTRY_ID)
    expect(darBefore).not.toBeNull()

    await cell.click()
    const dialog = page.getByRole('dialog', { name: G1_NAME })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Past resolutions')).toBeVisible()
    await dialog.getByLabel('Note (optional)').fill('e2e')
    await dialog.getByRole('button', { name: 'Keep DAR', exact: true }).click()
    await expect(page.getByText('Kept the DAR.')).toBeVisible({ timeout: 20_000 })

    await expect.poll(async () => (await readResolutions(G1, d)).map((r) => r.choice), { timeout: 30_000 })
      .toEqual(['use_soundoff', 'keep_dar'])
    const resolutions = await readResolutions(G1, d)
    expect(resolutions[1].note).toBe('e2e')

    // Reloading proves the marker is gone because of the stored decision, not because of client state.
    await gotoResilient(page, dmcUrl)
    await expect(dateCell(g1Row(page), 0)).not.toContainText('≠')

    // The DAR is exactly what it was before the click — Keep DAR writes only the decision.
    const darAfter = await readDar(DAR_SRC_G1_ENTRY_ID)
    expect(darAfter).toEqual(darBefore)
    expect(ms(darAfter!.time_out)).toBe(phtMs(d, '19:00'))
  })

  test('a suggestion cell leads to the DAR page for that guard and day', async ({ page }) => {
    const { d1 } = dates
    await gotoResilient(page, dmcUrl)
    await dateCell(g1Row(page), 1).click()

    await page.waitForURL((u) => u.pathname.endsWith(`/daily-reports/${d1}/dar`), { timeout: 30_000 })
    const url = new URL(page.url())
    expect(url.searchParams.get('det')).toBe(DAR_SRC_DETACHMENT_ID)
    expect(url.searchParams.get('guard')).toBe(G1)

    // G1 has no DAR entry on D + 1, so the page says so and shows what the sound-off says; had a card
    // existed, it would offer the sound-off times instead.
    const banner = page.getByText(`No DAR entry for ${G1_NAME} yet`)
    const useTimes = page.getByRole('button', { name: /^Use sound-off times \(/ })
    await expect(banner.or(useTimes).first()).toBeVisible({ timeout: 30_000 })
    if (await banner.isVisible()) {
      await expect(page.getByText(/Sound-off: 0?8:00\s*[–-]\s*20:00/)).toBeVisible()
    } else {
      await expect(useTimes).toContainText(/0?8:00\s*[–-]\s*20:00/)
    }
  })

  test('the database refuses a direct write of hours at an owned date', async () => {
    const { d } = dates
    const before = await readCell(G1, d)
    expect(before).not.toBeNull()

    // A real signed-in supervisor session on the anon key — the same thing the browser would send.
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    const email = process.env.E2E_TEST_SUPERVISOR_EMAIL
    const password = process.env.E2E_TEST_PASSWORD
    if (!url || !anon || !email || !password) throw new Error('Missing supabase / supervisor e2e env (source e2e/fixtures/test-env.sh)')
    if (!isLocalSupabaseUrl(url)) {
      throw new Error(`Refusing to sign in against ${url} (local only).`)
    }
    const sup = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } })
    const signedIn = await sup.auth.signInWithPassword({ email, password })
    expect(signedIn.error).toBeNull()

    // The supervisor IS admitted by the RLS policy "dtr: sa confirm update" (migration 016), so a refusal
    // with this message comes from the DAR guard on dtr_entries — not from RLS (which would match 0 rows).
    const { data, error } = await sup.from('dtr_entries')
      .update({ hours_worked: 99 }).eq('id', before!.id).select('id')
    expect(error).not.toBeNull()
    expect(error!.code).toBe('42501')
    expect(error!.message).toContain('records hours in the DAR')
    expect(data ?? []).toHaveLength(0)

    const after = await readCell(G1, d)
    expect(after).not.toBeNull()
    expect(after!.hours_worked).toBe(before!.hours_worked)
    expect(after!.time_out).toBe(before!.time_out)
    expect(after!.updated_at).toBe(before!.updated_at)
  })

  test('the inbox header counts every unread and total row, not just the first 100', async ({ page }) => {
    // Rows other specs left for this supervisor count too, so the expectation is read from the database
    // right before the page is loaded.
    const counts = await inboxCounts()
    expect(counts.mineUnread).toBe(DAR_SRC_NOTIF_UNREAD)
    expect(counts.mineTotal).toBe(DAR_SRC_NOTIF_UNREAD + DAR_SRC_NOTIF_READ)
    expect(counts.total).toBeGreaterThan(100)

    await gotoResilient(page, '/dashboard/supervisors-portal/notifications')
    await expect(page.locator('#main-content').getByText(`${counts.unread} unread · ${counts.total} total`, { exact: true }))
      .toBeVisible({ timeout: 20_000 })
  })

  // LAST: it changes the site.
  test('switching DAR off keeps the historical days on the DAR and reachable from the DMC', async ({ page }) => {
    const { d } = dates

    // Switching off closes [D, today] into the hours history (the guard trigger does that, not the app).
    const { error } = await darSrcAdmin().from('detachments')
      .update({ is_dar_enabled: false }).eq('id', DAR_SRC_DETACHMENT_ID)
    expect(error).toBeNull()
    const history = await readHistory()
    expect(history).toHaveLength(1)
    expect(history[0].owned_from).toBe(d)

    // The day is still reachable and still says where its hours come from.
    await gotoResilient(page, darSrcDarUrl(d))
    await expect(page.locator('#main-content').getByText(/DAR is switched off at .*\bstill come from the DAR/)).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('#main-content').getByText(DAR_SRC_DETACHMENT_NAME, { exact: true }).first()).toBeVisible()
    await expect(page.getByRole('heading', { name: 'DAR not enabled' })).toHaveCount(0)
    // The cards still render with G1 on the post (the signed card is collapsed to its summary, so the
    // sound-off button inside it is not asserted here).
    await expect(page.locator('#main-content').getByText('DS: ' + G1_NAME)).toBeVisible()
    // The DMC still treats the day as DAR-owned: the D cell leads to that same page.
    await gotoResilient(page, dmcUrl)
    // Switched off, the chip has no ownership date to quote any more (ownsFrom is null): the "some days shown" wording.
    await expect(page.locator('#main-content').getByTitle('Hours came from the DAR on some days shown').first()).toBeVisible()
    await dateCell(g1Row(page), 0).click()
    const editInDar = page.getByRole('link', { name: 'Edit in DAR' })
    await expect(editInDar).toBeVisible()
    await editInDar.click()
    await page.waitForURL((u) => u.pathname.endsWith(`/daily-reports/${d}/dar`), { timeout: 30_000 })
    await expect(page.locator('#main-content').getByText(/DAR is switched off at .*\bstill come from the DAR/)).toBeVisible({ timeout: 30_000 })
  })
})


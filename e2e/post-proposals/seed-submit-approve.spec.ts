// e2e/post-proposals/seed-submit-approve.spec.ts
//
// Post Proposals happy paths, both audiences:
//
//   supervisor  Post setup → Seed from IDOF → Save draft → Submit for approval
//   admin       review queue (row deep-link) → Approve
//   result      5 real detachment_posts rows, both notifications fanned out,
//               and the portal's Post setup card off "No posts yet"
//
//   then admin  detachment Posts page → rename a post → Apply changes → confirm
//   result      the live post is renamed with no request left waiting
//
// Two sessions: the seeded supervisor drives the portal in its own context,
// the default admin `page` reviews and applies (both are admin-gated).
//
// The spec owns a DEDICATED detachment (see ./fixtures) because approving
// writes live posts and flips DAR readiness — side effects that would leak
// into the specs sharing E2E_TEST_DETACHMENT_ID.
//
// Gated with the rest of e2e.yml: nightly, or the `run-e2e` label on a PR.

import { test, expect } from '../fixtures/test'
import { gotoResilient } from '../fixtures/nav'
import {
  seedPostSetupFixture, cleanupPostSetupFixture, activePosts, openProposal,
  proposalStatus, countNotifications,
  POST_SETUP_DETACHMENT_ID, EXPECTED_DS_POSTS, EXPECTED_NS_POSTS, EXPECTED_TOTAL_POSTS,
} from './fixtures'

// Serial: the admin test edits the posts the supervisor's request created, and both share the one fixture site.
test.describe.serial('Post proposals — seed, submit, approve, then apply', () => {
  test.beforeAll(async () => { await seedPostSetupFixture() })
  test.afterAll(async () => { await cleanupPostSetupFixture() })

  test('supervisor seeds from IDOF and submits; admin approves into the live post table', async ({ page, browser }) => {
    test.setTimeout(300_000)

    // Nothing exists yet — otherwise a later "it worked" assertion could be
    // satisfied by leftovers rather than by this run.
    expect(await activePosts()).toHaveLength(0)
    expect(await openProposal()).toBeNull()

    // ── Supervisor session: seed → save → submit ────────────────────────────
    const supCtx = await browser.newContext({ storageState: 'e2e/.auth/supervisor.json' })
    const sup = await supCtx.newPage()

    await gotoResilient(sup, `/dashboard/supervisors-portal/daily-reports?det=${POST_SETUP_DETACHMENT_ID}`)
    const setupCard = sup.getByRole('link', { name: /Post setup/i })
    await expect(setupCard).toContainText('No posts yet', { timeout: 20_000 })

    await gotoResilient(sup, `/dashboard/supervisors-portal/daily-reports/post-setup?det=${POST_SETUP_DETACHMENT_ID}`)

    // Seed from the fixture IDOF: 3 DS + 2 NS permanent slots every weekday.
    // The dialog's confirm button names the count, which doubles as an
    // assertion that seedFromIdof read the ledger we seeded.
    await sup.getByRole('button', { name: 'Seed from IDOF' }).click()
    const seedDialog = sup.getByRole('dialog').filter({ hasText: 'Seed posts from IDOF' })
    await expect(seedDialog).toBeVisible({ timeout: 15_000 })
    await expect(seedDialog).toContainText(
      `Will generate ${EXPECTED_DS_POSTS} day-shift + ${EXPECTED_NS_POSTS} night-shift posts.`,
    )
    await seedDialog.getByRole('button', { name: `Generate ${EXPECTED_TOTAL_POSTS} posts` }).click()
    await expect(seedDialog).toBeHidden()

    await sup.getByRole('button', { name: 'Save draft' }).click()
    // The draft row is the observable effect of the save; poll the DB rather
    // than a toast so a missed toast cannot pass as a successful save.
    await expect.poll(async () => (await openProposal())?.status ?? null, { timeout: 30_000 })
      .toBe('draft')

    await sup.getByRole('button', { name: 'Submit for approval' }).click()
    await expect.poll(async () => (await openProposal())?.status ?? null, { timeout: 30_000 })
      .toBe('submitted')

    const proposal = await openProposal()
    expect(proposal).not.toBeNull()
    const proposalId = proposal!.id

    // PR2 Task 15: the admin audience was notified on file. Still zero posts —
    // submitting must not touch the live table.
    await expect.poll(() => countNotifications('admin_notifications', 'post_proposal_filed'), { timeout: 20_000 })
      .toBeGreaterThan(0)
    expect(await activePosts()).toHaveLength(0)

    // The portal card reflects the new state.
    await gotoResilient(sup, `/dashboard/supervisors-portal/daily-reports?det=${POST_SETUP_DETACHMENT_ID}`)
    await expect(sup.getByRole('link', { name: /Post setup/i }))
      .toContainText('Awaiting admin approval', { timeout: 20_000 })

    // ── Admin session: approve from the review queue ────────────────────────
    // `?row=` deep-links the expanded row, which is what mounts ReviewPanel.
    await gotoResilient(page, `/dashboard/admin/clients/idof/post-proposals?row=${proposalId}`)
    // Scope to ReviewPanel: the queue's bulk action bar also carries an
    // "Approve" button, and bulk-approve does nothing without a row selection.
    const reviewPanel = page.locator('section').filter({ hasText: 'Pending post proposal' }).first()
    await expect(reviewPanel).toBeVisible({ timeout: 45_000 })
    const approve = reviewPanel.getByRole('button', { name: 'Approve', exact: true })
    // The proposal mirrors the IDOF exactly, so the gate must permit approval.
    await expect(approve).toBeEnabled({ timeout: 20_000 })
    await approve.click()

    // Poll for the terminal outcome, folding ReviewPanel's inline error into the
    // polled value so a gate rejection fails with its reason instead of a bare
    // "still submitted". Checking the error's ABSENCE instead would be vacuous:
    // it passes on the first tick, before the action's response even lands.
    // On success the panel UNMOUNTS (router.refresh moves the row to Approved),
    // so a detached locator is the expected happy path, not an error.
    const panelError = reviewPanel.locator('p.text-rose-800')
    await expect.poll(async () => {
      const inline = await panelError.first().textContent({ timeout: 1_000 }).catch(() => null)
      if (inline?.trim()) return `approve rejected: ${inline.trim()}`
      return await proposalStatus(proposalId)
    }, { timeout: 60_000 }).toBe('approved')

    // ── The point of the whole flow: real posts, with the IDOF's shape ──────
    const posts = await activePosts()
    expect(posts).toHaveLength(EXPECTED_TOTAL_POSTS)
    expect(posts.filter(p => p.shift_filter === 'DS')).toHaveLength(EXPECTED_DS_POSTS)
    expect(posts.filter(p => p.shift_filter === 'NS')).toHaveLength(EXPECTED_NS_POSTS)
    // Every slot is authorized on every weekday, so each post is too — this is
    // what catches a days_active that silently collapsed to a single day.
    for (const post of posts) expect(post.days_active).toHaveLength(7)

    // PR2 Task 15: the filer was told. The registry audience for this kind is
    // [{"t":"filer"}], so a missing filerUserId would leave this at zero.
    await expect.poll(() => countNotifications('supervisor_notifications', 'post_proposal_reviewed'), { timeout: 20_000 })
      .toBeGreaterThan(0)

    // And the portal card is off "No posts yet".
    await gotoResilient(sup, `/dashboard/supervisors-portal/daily-reports?det=${POST_SETUP_DETACHMENT_ID}`)
    const cardAfter = sup.getByRole('link', { name: /Post setup/i })
    await expect(cardAfter).toBeVisible({ timeout: 20_000 })
    await expect(cardAfter).not.toContainText('No posts yet')
    await expect(cardAfter).not.toContainText('Awaiting admin approval')

    await supCtx.close()
  })

  test('admin renames a live post and applies it in one step', async ({ page }) => {
    test.setTimeout(180_000)
    const newName = 'E2E Main Gate'

    await gotoResilient(page, `/dashboard/admin/clients/detachments/${POST_SETUP_DETACHMENT_ID}/posts`)
    const nameField = page.locator('tr[id^="prow-"]').first().getByPlaceholder('Post name')
    await expect(nameField).toBeVisible({ timeout: 45_000 })
    await nameField.fill(newName)
    await nameField.blur()

    await page.getByRole('button', { name: 'Apply changes' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('1 changed', { timeout: 15_000 })
    // Turning DAR on changes payroll hours, so it must never be pre-ticked.
    await expect(dialog.getByRole('checkbox', { name: /turn DAR on/i })).not.toBeChecked()
    await dialog.getByRole('button', { name: 'Apply changes' }).click()

    // Fold the editor's inline error into the polled value, so a refusal fails with its reason.
    const inlineError = page.locator('p.text-rose-800')
    await expect.poll(async () => {
      const inline = await inlineError.first().textContent({ timeout: 1_000 }).catch(() => null)
      if (inline?.trim()) return `apply refused: ${inline.trim()}`
      return (await activePosts()).some(p => p.post_name === newName) ? 'applied' : 'not yet'
    }, { timeout: 60_000 }).toBe('applied')

    // Applied, not filed: nothing is left waiting for a second approval.
    expect(await openProposal()).toBeNull()
    expect(await activePosts()).toHaveLength(EXPECTED_TOTAL_POSTS)
  })
})

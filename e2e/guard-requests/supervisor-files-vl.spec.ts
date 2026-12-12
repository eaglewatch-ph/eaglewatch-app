// e2e/guard-requests/supervisor-files-vl.spec.ts
//
// Critical path 1: a SUPERVISOR files a Vacation Leave request from the roster
// (status pill → movement modal → VL form → fill + submit), and it then shows
// up in the ADMIN guard-request queue.
//
// Two sessions: the seeded supervisor files (own browser context), the default
// admin `page` verifies the queue (the admin queue is admin-gated). FieldRow
// labels in the VL form aren't programmatically associated with their inputs,
// so each field is targeted by its FieldRow (label → sibling input).

import { test, expect } from '../fixtures/test'
import { cleanup, getRequestStatus, findRequestIdByReason, countNotifications, TEST_IDS } from '../fixtures/seed'
import { gotoResilient } from '../fixtures/nav'

test.describe('Supervisor files VL', () => {
  let createdRequestId: string | null = null

  test.afterEach(async () => {
    if (createdRequestId) {
      await cleanup(createdRequestId)
      createdRequestId = null
    }
  })

  test('supervisor files VL → admin queue shows it', async ({ page, browser }) => {
    test.setTimeout(150_000)
    const guardName = process.env.E2E_TEST_GUARD_NAME ?? 'E2E Test Guard'
    // Unique marker so we can recover the created row regardless of worker order.
    const reason = `E2E VL ${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10)
    const tenDays = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString().slice(0, 10)

    // ── Supervisor session: file the VL from the roster ──────────────────────
    const supCtx = await browser.newContext({ storageState: 'e2e/.auth/supervisor.json' })
    const sup = await supCtx.newPage()
    // Resilient nav (see nav.ts) — the roster's first cold compile in CI can
    // blow the default goto/heading budget.
    await gotoResilient(sup, `/dashboard/supervisors-portal/roster?det=${TEST_IDS.detachmentId}`)

    // Open the guard-REQUEST panel on the guard's row → pick Vacation Leave.
    // The status pill opens the MOVEMENT panel; filing a request is its own
    // per-row button ('File request', shown as 'Request' in compact rows).
    // Options are the bare REQUEST_TYPE_LABEL values — no "Request " prefix.
    const row = sup.getByRole('row', { name: new RegExp(guardName, 'i') }).first()
    await row.getByRole('button', { name: /^(file )?request$/i }).click()
    const requestModal = sup.locator('div.fixed.inset-0.z-50', { hasText: 'Request Type' })
    await expect(requestModal).toBeVisible({ timeout: 15_000 })
    await requestModal.getByRole('combobox').first().click()
    await sup.getByRole('option', { name: /^vacation leave$/i }).click()

    // The VL form (own modal). Target fields via their FieldRow label.
    const form = sup.locator('div.fixed.inset-0.z-50', { hasText: 'Submit Request to Admin' })
    await form.locator('div:has(> label:has-text("Start date")) input[type="date"]').fill(tomorrow)
    await form.locator('div:has(> label:has-text("End date")) input[type="date"]').fill(tenDays)
    await form.locator('div:has(> label:has-text("Reason")) textarea').fill(reason)

    // Letter + ticket uploads. PR6c (#287) replaced the two plain <input
    // type=file> with <EagerUploader>, each of which renders a PhotoInput with
    // a VISIBLE main input PLUS a hidden (display:none) Android-camera fallback.
    // So a flat input[type="file"].nth(0|1) now lands on letter-main /
    // letter-FALLBACK (setInputFiles on a display:none input hangs). Scope to
    // each field's FieldRow and take the main (first) input — the same
    // FieldRow-label convention the date/reason fields above use. The picked
    // file uploads EAGERLY to the public `photos` bucket on select, so wait for
    // its "✓ done" tile before continuing: submit() bails while a file is still
    // pending, and the submit button reads "Submitting…" (not its real label)
    // until every upload settles.
    const letterRow = form.locator('div:has(> label:has-text("Request letter"))')
    await letterRow.locator('input[type="file"]').first().setInputFiles({
      name: 'letter.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n'),
    })
    await expect(letterRow.getByText('✓ done')).toBeVisible({ timeout: 15_000 })

    const ticketRow = form.locator('div:has(> label:has-text("Proof of return ticket"))')
    await ticketRow.locator('input[type="file"]').first().setInputFiles({
      name: 'ticket.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n'),
    })
    await expect(ticketRow.getByText('✓ done')).toBeVisible({ timeout: 15_000 })

    // Section 3 must show the guard's details to their own supervisor: fetchGuardDetails' scope check (lib/guard-requests/
    // guard-scope.ts) once read a column employees does not have and answered "not in scope" for every supervisor.
    await expect(form.getByText(/^Hired /)).toBeVisible({ timeout: 15_000 })
    await expect(form.getByText('No guard details available.')).toHaveCount(0)
    await sup.getByPlaceholder(/vacation days|gear allowance/i).fill('2 vacation days')
    await form.getByRole('button', { name: /yes/i }).first().click() // ✓ Yes recommendation

    await sup.getByRole('button', { name: /submit request to admin/i }).click()
    // Success = the panel closes. The unified QuickFileModal fires no success
    // toast — `onSubmitted` is optional and NO caller in the app supplies one,
    // so the old "Request submitted for review" flash no longer exists on any
    // filing path. Anchored on the "Request Type" label rather than the submit
    // button, whose text flips to "Submitting…" mid-flight and would report a
    // false close. The DB assertions below are what actually prove it persisted.
    await expect(requestModal).toBeHidden({ timeout: 15_000 })

    // Recover the created request id (proves the server action persisted it).
    let id: string | null = null
    await expect.poll(async () => (id = await findRequestIdByReason(reason)), { timeout: 8_000 })
      .not.toBeNull()
    createdRequestId = id
    expect(await getRequestStatus(createdRequestId!)).toBe('pending')

    // The 'filed' event fans out to the admin pool. This resolves recipients
    // UNDER THE SUPERVISOR SESSION — the exact read path that broke before the
    // service-role fan-out fix (a supervisor can't SELECT the admin pool after
    // RLS#1). >0 notifications proves both the read and the write landed.
    await expect.poll(() => countNotifications(createdRequestId!), { timeout: 8_000 })
      .toBeGreaterThan(0)
    await supCtx.close()

    // ── Admin session (default page): the request surfaces in the queue ──────
    // Resilient nav — the queue + detail routes' first cold compile in CI can
    // blow the default goto budget (see fixtures/nav.ts).
    await gotoResilient(page, '/dashboard/admin/deployment/guard-request')
    await expect(page.getByRole('heading', { name: /guard request/i })).toBeVisible()
    // The list renders each request twice (table at md+, cards on phones; one is hidden by CSS).
    await expect(page.getByText(guardName).filter({ visible: true }).first()).toBeVisible({ timeout: 8_000 })
    // And the admin can open the supervisor-filed request directly.
    await gotoResilient(page, `/dashboard/admin/deployment/guard-request/${createdRequestId}`)
    await expect(page.getByText(/pending/i).first()).toBeVisible({ timeout: 8_000 })
  })
})

import { test, expect } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// Guard Onboarding LMS — Plan 4 invite smoke.
// Runs as the seeded ADMIN (no employee row needed — the admin is the operator
// who clicks "Invite to training" on a guard's profile).
//
// What this covers:
//   1. Navigate to the guard profile for the seeded supervisor employee.
//   2. Open the "Invite to training" dialog (button in the action bar).
//   3. Fill the "Guard email" input with a unique test address and send.
//   4. Expect a success message: "Invite sent to <email>."
//   5. Query training_invites via service-role and assert:
//        • sent_to matches the submitted address
//        • consumed_at is null (not yet used)
//        • expires_at is in the future
//
// NOTE: no email is really sent. Locally (next dev) sendEmail is a no-op and
// sendTrainingInviteEmail still returns { ok: true } (only production makes
// the send a hard gate). On CI the suite runs a production build, where
// E2E_EMAIL_SINK makes sendEmail report success without sending
// (lib/notifications/e2e-email-sink.ts). We assert the ROW, not an email.

test.use({ storageState: 'e2e/.auth/admin.json' })

const SHOT = (n: string) => ({ path: `/tmp/invite-smoke-${n}.png`, fullPage: true })

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

// Use a unique address per run so repeated CI runs don't collide on a
// consumed/existing invite row.
const STAMP = Date.now()
const TEST_EMAIL = `e2e-invite-${STAMP}@example-training.test`

let employeeId = ''

test.beforeAll(async () => {
  const sb = admin()
  // Resolve the supervisor's employee row.
  // E2E_TEST_SUPERVISOR_ID is the supervisor's auth user id (employees.user_id).
  const supUserId = process.env.E2E_TEST_SUPERVISOR_ID!
  const { data: emp } = await sb.from('employees').select('id').eq('user_id', supUserId).limit(1).maybeSingle()
  if (!emp?.id) throw new Error('Supervisor has no employee row — check E2E_TEST_SUPERVISOR_ID.')
  employeeId = emp.id
})

test.afterAll(async () => {
  const sb = admin()
  // Delete all test invite rows so reruns start clean. We key by sent_to
  // because the test address is unique per run.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (sb as any).from('training_invites').delete().eq('sent_to', TEST_EMAIL)
})

test('invite dialog sends invite and records training_invites row', async ({ page }) => {
  // ── Navigate to the guard's admin profile ──
  await page.goto(`/dashboard/admin/human-resources/employees/${employeeId}`)
  await page.waitForLoadState('networkidle')
  // Generous timeout for first-hit Turbopack compile in CI.
  await expect(page.locator('h1, h2').first()).toBeVisible({ timeout: 30_000 })
  await page.screenshot(SHOT('1-profile'))

  // ── Open the "Invite to training" dialog ──
  // The button is in the action bar rendered by EmployeeProfile's actions array.
  const inviteBtn = page.getByRole('button', { name: /invite to training/i })
  await expect(inviteBtn).toBeVisible({ timeout: 10_000 })
  await inviteBtn.click()

  // The dialog should open with a "Guard email" label and input.
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible({ timeout: 5_000 })
  // Scope to the dialog title (the profile button also matches /invite.*to training/i).
  await expect(dialog.getByRole('heading', { name: /to training/i })).toBeVisible()
  await page.screenshot(SHOT('2-dialog-open'))

  // ── Fill the email and submit ──
  const emailInput = page.getByLabel(/guard email/i)
  await emailInput.clear()
  await emailInput.fill(TEST_EMAIL)

  const sendBtn = page.getByRole('button', { name: /send invite/i })
  await expect(sendBtn).toBeEnabled()
  await sendBtn.click()

  // ── Assert success message ──
  // InviteToTrainingDialog sets msg: `Invite sent to ${email}.`
  await expect(page.getByText(`Invite sent to ${TEST_EMAIL}.`)).toBeVisible({ timeout: 15_000 })
  await page.screenshot(SHOT('3-success'))

  // ── Assert the DB row ──
  const sb = admin()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: invite } = await (sb as any)
    .from('training_invites')
    .select('id, sent_to, consumed_at, expires_at')
    .eq('employee_id', employeeId)
    .eq('sent_to', TEST_EMAIL)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  expect(invite).not.toBeNull()
  expect(invite!.sent_to).toBe(TEST_EMAIL)
  expect(invite!.consumed_at).toBeNull()
  expect(new Date(invite!.expires_at).getTime()).toBeGreaterThan(Date.now())
})

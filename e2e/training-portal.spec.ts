import { test, expect } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// Guard Onboarding LMS — Plan 2 guard portal smoke.
// Runs as the seeded SUPERVISOR (an active user WITH an employees row, so the
// portal resolves their identity — the seeded admin has no employee row and
// would only see the friendly empty state). Seeds a published module with a
// guide lesson + a signature-acknowledgement lesson (media-free so no storage
// object is needed locally) plus a DRAFT module to prove RLS hides it, then
// walks: Home → guide (read → mark complete) → acknowledgement (sign) → My Records.

test.use({ storageState: 'e2e/.auth/supervisor.json' })

const SHOT = (n: string) => ({ path: `/tmp/portal-smoke-${n}.png`, fullPage: true })

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

const PUB_TITLE = `PORTAL E2E — Orientation ${Date.now()}`
const DRAFT_TITLE = `PORTAL E2E — Draft ${Date.now()}`

let pubModuleId = ''
let draftModuleId = ''
let guideLessonId = ''
let ackLessonId = ''
let supervisorEmployeeId = ''

test.beforeAll(async () => {
  const sb = admin()

  // default curriculum (seeded by the Plan-1 migration)
  const { data: curr } = await sb.from('training_curricula').select('id').eq('is_default', true).limit(1).maybeSingle()
  if (!curr) throw new Error('No default curriculum found in the seeded DB.')

  // resolve the supervisor's employee row (for cleanup of their progress/acks)
  const supUserId = process.env.E2E_TEST_SUPERVISOR_ID!
  const { data: emp } = await sb.from('employees').select('id').eq('user_id', supUserId).limit(1).maybeSingle()
  supervisorEmployeeId = emp?.id ?? ''

  const { data: pub } = await sb.from('training_modules')
    .insert({ curriculum_id: curr.id, title: PUB_TITLE, is_required: true, status: 'published', position: 90 })
    .select('id').single()
  pubModuleId = pub!.id

  const { data: drf } = await sb.from('training_modules')
    .insert({ curriculum_id: curr.id, title: DRAFT_TITLE, is_required: true, status: 'draft', position: 91 })
    .select('id').single()
  draftModuleId = drf!.id

  const { data: guide } = await sb.from('training_lessons')
    .insert({ module_id: pubModuleId, type: 'guide', title: 'House Rules', guide_markdown: 'Always wear your uniform.\nReport on time.', position: 0 })
    .select('id').single()
  guideLessonId = guide!.id

  const { data: ack } = await sb.from('training_lessons')
    .insert({ module_id: pubModuleId, type: 'acknowledgement', title: 'Code of Conduct', ack_text: 'I will follow the code of conduct.', ack_requires_signature: true, position: 1 })
    .select('id').single()
  ackLessonId = ack!.id
})

test.afterAll(async () => {
  const sb = admin()
  // modules cascade to lessons → lesson_progress / acknowledgements (FK on delete cascade)
  if (pubModuleId) await sb.from('training_modules').delete().eq('id', pubModuleId)
  if (draftModuleId) await sb.from('training_modules').delete().eq('id', draftModuleId)
  if (supervisorEmployeeId) {
    await sb.from('training_enrollments').delete().eq('employee_id', supervisorEmployeeId)
  }
})

test.describe('Guard training portal (Plan 2)', () => {
  test('Home → guide complete → acknowledge → My Records', async ({ page }) => {
    // ── Home ──
    await page.goto('/dashboard/training')
    await page.waitForLoadState('networkidle')
    // generous timeout absorbs the first-hit Turbopack route compile
    await expect(page.getByText('New Guard Onboarding')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText(PUB_TITLE)).toBeVisible()
    await expect(page.getByText(DRAFT_TITLE)).toHaveCount(0)   // RLS hides the draft
    await page.screenshot(SHOT('1-home'))

    // ── Guide lesson: read → Mark complete (no media gate for text guides) ──
    await page.goto(`/dashboard/training/lesson/${guideLessonId}`)
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('heading', { name: 'House Rules' })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('Always wear your uniform.')).toBeVisible()
    const complete = page.getByRole('button', { name: 'Mark complete' })
    await expect(complete).toBeEnabled()   // guide is completable immediately
    await complete.click()
    // Lessons auto-advance to the next INCOMPLETE sibling in the module
    // (getLessonForGuard → nextHref, app/dashboard/training/loader.ts), so
    // finishing the guide lands on the unsigned ack lesson — not the portal
    // home. Home is only reached once the module has nothing left (asserted
    // after the acknowledgement below).
    await page.waitForURL(`**/dashboard/training/lesson/${ackLessonId}`)
    await page.screenshot(SHOT('2-after-guide'))

    // ── Acknowledgement lesson: sign ──
    await page.goto(`/dashboard/training/lesson/${ackLessonId}`)
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('heading', { name: 'Code of Conduct' })).toBeVisible({ timeout: 30_000 })
    const ackBtn = page.getByRole('button', { name: 'I acknowledge' })
    await expect(ackBtn).toBeDisabled()    // disabled until a signature is typed
    await page.locator('#ack-sig').fill('E2E Test Supervisor')
    await expect(ackBtn).toBeEnabled()
    await ackBtn.click()
    await page.waitForURL('**/dashboard/training')
    await page.screenshot(SHOT('3-after-ack'))

    // ── My Records: both entries listed ──
    await page.goto('/dashboard/training/records')
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('heading', { name: 'My Records' })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('House Rules')).toBeVisible()
    await expect(page.getByText('Code of Conduct')).toBeVisible()
    await expect(page.getByText(/signed/i)).toBeVisible()   // the ack shows its signature
    await page.screenshot(SHOT('4-records'))
  })
})

test.describe('Admin preview as guard', () => {
  // Override the file-level supervisor state — preview is admin-gated.
  test.use({ storageState: 'e2e/.auth/admin.json' })

  test('admin gets an auto-provisioned profile, then previews a guard read-only', async ({ page }) => {
    // No ?as= → the admin now gets their OWN portal. ensureAdminTrainingProfile()
    // (lib/training/office-staff.ts, called from app/dashboard/training/page.tsx)
    // auto-creates a hidden office-staff employee for any admin lacking one, so
    // the old "No training profile is linked" empty state is unreachable for an
    // admin by design — that was the whole point of the Admin Training Access
    // change. Assert the provisioning worked rather than the retired empty state.
    await page.goto('/dashboard/training')
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('heading', { name: 'Overall progress' })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText(/No training profile is linked/i)).toHaveCount(0)

    // With ?as=<seeded guard> → preview banner + published content visible.
    const guardId = process.env.E2E_TEST_GUARD_ID!
    await page.goto(`/dashboard/training?as=${guardId}`)
    await page.waitForLoadState('networkidle')
    await expect(page.getByText(/Preview — read only/i)).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText(PUB_TITLE)).toBeVisible()

    // The guide lesson opens in preview with writes disabled.
    await page.goto(`/dashboard/training/lesson/${guideLessonId}?as=${guardId}`)
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('heading', { name: 'House Rules' })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('button', { name: /Read-only preview/i })).toBeDisabled()
    await page.screenshot(SHOT('5-admin-preview'))
  })
})

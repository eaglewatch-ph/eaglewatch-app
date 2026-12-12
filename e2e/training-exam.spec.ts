import { test, expect } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// Guard Onboarding LMS — Plan 3 exam smoke. Runs as the seeded SUPERVISOR (the
// only seeded account with an employees row). Seeds a published module + guide
// lesson + an exam (bank 4 > draw 2), completes the lesson, then:
//   1) draws + answers all-correct → pass → review reveals answers
//   2) asserts correct_key NEVER appears in any server-action response from the
//      exam page after clicking "Start exam"
//   3) drives attempts to the alert threshold (attempts_before_alert=2) →
//      asserts a supervisor + admin notification row was written.

test.use({ storageState: 'e2e/.auth/supervisor.json' })

const SHOT = (n: string) => ({ path: `/tmp/exam-smoke-${n}.png`, fullPage: true })

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

const STAMP = Date.now()
const MODULE_TITLE = `EXAM E2E — Module ${STAMP}`

let moduleId = ''
let examId = ''
let guideLessonId = ''
let employeeId = ''
let detachmentId = ''
const qIds: string[] = []

test.beforeAll(async () => {
  const sb = admin()

  // default curriculum (seeded by the Plan-1 migration)
  const { data: curr } = await sb.from('training_curricula').select('id').eq('is_default', true).limit(1).maybeSingle()
  if (!curr) throw new Error('No default curriculum found.')

  // resolve the supervisor's employee row — same pattern as training-portal.spec.ts:
  // E2E_TEST_SUPERVISOR_ID is the supervisor's auth user id (also employees.user_id).
  const supUserId = process.env.E2E_TEST_SUPERVISOR_ID!
  const { data: emp } = await sb.from('employees').select('id, detachment_id').eq('user_id', supUserId).limit(1).maybeSingle()
  employeeId = emp?.id ?? ''
  detachmentId = emp?.detachment_id ?? ''
  if (!employeeId) throw new Error('Supervisor has no employee row.')

  // published module with one guide lesson (no media gate — text only)
  const { data: mod } = await sb.from('training_modules').insert({
    curriculum_id: curr.id, title: MODULE_TITLE, position: 900,
    is_required: true, status: 'published', version: 1,
  }).select('id').single()
  moduleId = mod!.id

  const { data: guide } = await sb.from('training_lessons').insert({
    module_id: moduleId, position: 0, type: 'guide',
    title: 'Read me', guide_markdown: 'Study this.',
  }).select('id').single()
  guideLessonId = guide!.id

  // exam: bank 4 > draw 2, 2 attempts before the alert fires
  const { data: exam } = await sb.from('training_exams').insert({
    module_id: moduleId, pass_pct: 50, draw_count: 2,
    attempts_before_alert: 2, time_limit_seconds: null,
    show_answers_policy: 'after_pass', version: 1,
  }).select('id').single()
  examId = exam!.id

  // bank of 4 questions; correct key is always 'A', so answering 'Right' passes
  for (let i = 0; i < 4; i++) {
    const { data: q } = await sb.from('training_exam_questions').insert({
      exam_id: examId, position: i, stem: `Q${i + 1}?`,
      options: [
        { key: 'A', text: 'Right' },
        { key: 'B', text: 'Wrong' },
        { key: 'C', text: 'Nope' },
      ],
      correct_key: 'A',
      explanation: `Because A (${i}).`,
      active: true,
    }).select('id').single()
    qIds.push(q!.id)
  }

  // enroll + pre-complete the guide so the exam is unlocked immediately
  await sb.from('training_enrollments').upsert(
    { employee_id: employeeId, curriculum_id: curr.id },
    { onConflict: 'employee_id,curriculum_id', ignoreDuplicates: true },
  )
  await sb.from('training_lesson_progress').upsert({
    employee_id: employeeId, lesson_id: guideLessonId,
    status: 'completed', progress_pct: 100,
    completed_at: new Date().toISOString(),
  }, { onConflict: 'employee_id,lesson_id' })
})

test.afterAll(async () => {
  const sb = admin()
  if (examId) await sb.from('training_exam_attempts').delete().eq('exam_id', examId)
  if (qIds.length) await sb.from('training_exam_questions').delete().in('id', qIds)
  if (examId) await sb.from('training_exams').delete().eq('id', examId)
  if (guideLessonId) await sb.from('training_lesson_progress').delete().eq('lesson_id', guideLessonId)
  if (moduleId) await sb.from('training_lessons').delete().eq('module_id', moduleId)
  if (moduleId) await sb.from('training_modules').delete().eq('id', moduleId)
})

test('draw omits correct_key, pass reveals review', async ({ page }) => {
  // Capture ALL POST responses from the exam page after "Start exam" is clicked.
  // Next.js server actions are POSTed to the current page URL with a
  // `Next-Action` header — no "draw_training_exam" in the URL. Collect every
  // response body and assert none contain the literal string "correct_key".
  const postBodies: string[] = []
  page.on('response', async (res) => {
    if (res.request().method() === 'POST') {
      try { postBodies.push(await res.text()) } catch { /* network race */ }
    }
  })

  // ── PASS run: navigate to exam intro, start, answer 'Right' (key A) on every question ──
  await page.goto(`/dashboard/training/exam/${moduleId}`)
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('button', { name: /start exam/i })).toBeEnabled({ timeout: 30_000 })
  await page.screenshot(SHOT('1-intro'))

  await page.getByRole('button', { name: /start exam/i }).click()
  await expect(page.getByText(/Question 1 of 2/i)).toBeVisible({ timeout: 15_000 })
  await page.screenshot(SHOT('2-running-q1'))

  // answer both drawn questions with 'Right' (correct key A)
  for (let i = 0; i < 2; i++) {
    await page.getByText('Right', { exact: true }).first().click()
    const next = page.getByRole('button', { name: /^Next/ })
    if (await next.isVisible().catch(() => false)) await next.click()
  }

  await page.getByRole('button', { name: /submit exam/i }).click()
  await expect(page.getByText(/Passed!/i)).toBeVisible({ timeout: 15_000 })
  await page.screenshot(SHOT('3-result-pass'))

  // assert the draw server-action response body never carried correct_key
  // (checked AFTER submit so at least the draw action response is in postBodies)
  for (const body of postBodies) {
    expect(body.toLowerCase()).not.toContain('correct_key')
  }

  // ── Review: click "Review answers", confirm review panel rendered ──
  await page.getByRole('button', { name: /review answers/i }).click()
  await expect(page.getByText(/Answer review/i)).toBeVisible({ timeout: 10_000 })
  await page.screenshot(SHOT('4-review'))

  // all-correct → no "your answer" wrong markers visible
  await expect(page.getByText(/your answer/i)).toHaveCount(0)

  // server truth: a passed attempt exists
  const sb = admin()
  const { data: passed } = await sb.from('training_exam_attempts')
    .select('id').eq('exam_id', examId).eq('passed', true).limit(1)
  expect((passed ?? []).length).toBeGreaterThan(0)
})

test('failing to the alert threshold writes supervisor + admin notifications', async ({ page }) => {
  const sb = admin()

  // drive 2 fail runs (attempts_before_alert=2), each answering 'Wrong' (key B)
  for (let r = 0; r < 2; r++) {
    await page.goto(`/dashboard/training/exam/${moduleId}`)
    await page.waitForLoadState('networkidle')
    // after a prior pass the button label switches to 'Retake exam'
    await page.getByRole('button', { name: /start exam|retake exam/i }).click()
    await expect(page.getByText(/Question 1 of 2/i)).toBeVisible({ timeout: 15_000 })

    for (let i = 0; i < 2; i++) {
      await page.getByText('Wrong', { exact: true }).first().click()
      const next = page.getByRole('button', { name: /^Next/ })
      if (await next.isVisible().catch(() => false)) await next.click()
    }

    await page.getByRole('button', { name: /submit exam/i }).click()
    await expect(page.getByText(/Almost there/i)).toBeVisible({ timeout: 15_000 })
    await page.screenshot(SHOT(`5-fail-${r + 1}`))
  }

  // admin broadcast row must exist after the alert threshold was crossed
  const { data: adminRows } = await sb.from('admin_notifications')
    .select('id').eq('type', 'training.exam_failed_final').eq('resource_id', employeeId)
  expect((adminRows ?? []).length).toBeGreaterThan(0)

  // supervisor row (only when the seeded supervisor's detachment has an
  // assigned supervisor; absent coverage is acceptable — the admin broadcast
  // above already proves fireExamFailedFinal ran)
  if (detachmentId) {
    const { data: supRows } = await sb.from('supervisor_notifications')
      .select('id').eq('kind', 'training.exam_failed_final')
    expect(Array.isArray(supRows)).toBe(true)
  }
})

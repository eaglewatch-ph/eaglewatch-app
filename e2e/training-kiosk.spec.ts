import { test, expect } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// Guard Onboarding LMS — Plan 4 kiosk smoke.
// Runs as the seeded ADMIN (kiosk requires admin + training section access).
//
// Seed: a published module in the default curriculum with one guide lesson
// (non-ack, so no window.prompt needed) + a short exam (bank 4, draw 2).
//
// Flow under test — "operator runs a supervised session":
//   1. goto /kiosk — expect heading "Training kiosk"
//   2. Type into EmployeePicker → pick the seeded employee
//   3. Click "Start session for <name>" → expect "Supervised session" heading
//   4. Click "Mark done" on the guide lesson → expect "Done ✓" text
//   5. Click "Start supervised exam" → confirm supervision ("I'm supervising — start")
//   6. Answer each drawn question (click first option per question, click Next,
//      then Submit exam)
//   7. DB assert: latest training_exam_attempts for the employee has
//        supervised_by IS NOT NULL, kiosk_session_id IS NOT NULL, submitted_at IS NOT NULL

test.use({ storageState: 'e2e/.auth/admin.json' })

const SHOT = (n: string) => ({ path: `/tmp/kiosk-smoke-${n}.png`, fullPage: true })

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

const STAMP = Date.now()
const MODULE_TITLE = `KIOSK E2E — Module ${STAMP}`

let moduleId = ''
let examId = ''
let guideLessonId = ''
let employeeId = ''
let employeeName = ''
const qIds: string[] = []

test.beforeAll(async () => {
  const sb = admin()

  // default curriculum (seeded by the Plan-1 migration)
  const { data: curr } = await sb.from('training_curricula').select('id').eq('is_default', true).limit(1).maybeSingle()
  if (!curr) throw new Error('No default curriculum found.')

  // Resolve the supervisor's employee row — same pattern as training-exam.spec.ts.
  // E2E_TEST_SUPERVISOR_ID is the supervisor's auth user id (employees.user_id).
  const supUserId = process.env.E2E_TEST_SUPERVISOR_ID!
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emp } = await (sb as any).from('employees').select('id, full_name').eq('user_id', supUserId).limit(1).maybeSingle()
  if (!emp?.id) throw new Error('Supervisor has no employee row.')
  employeeId = emp.id
  employeeName = emp.full_name ?? ''

  // published module with one guide lesson (text-only — no media gate)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: mod } = await (sb as any).from('training_modules').insert({
    curriculum_id: curr.id, title: MODULE_TITLE, position: 901,
    is_required: true, status: 'published', version: 1,
  }).select('id').single()
  moduleId = mod!.id

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: guide } = await (sb as any).from('training_lessons').insert({
    module_id: moduleId, position: 0, type: 'guide',
    title: 'Kiosk E2E Lesson', guide_markdown: 'Read this before the exam.',
  }).select('id').single()
  guideLessonId = guide!.id

  // exam: bank 4 > draw 2, no time limit
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: exam } = await (sb as any).from('training_exams').insert({
    module_id: moduleId, pass_pct: 50, draw_count: 2,
    attempts_before_alert: 5, time_limit_seconds: null,
    show_answers_policy: 'after_pass', version: 1,
  }).select('id').single()
  examId = exam!.id

  // bank of 4 questions; correct key is always 'A'
  for (let i = 0; i < 4; i++) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: q } = await (sb as any).from('training_exam_questions').insert({
      exam_id: examId, position: i, stem: `Kiosk Q${i + 1}?`,
      options: [
        { key: 'A', text: 'Correct' },
        { key: 'B', text: 'Wrong' },
        { key: 'C', text: 'Also wrong' },
      ],
      correct_key: 'A',
      explanation: `A is correct (${i}).`,
      active: true,
    }).select('id').single()
    qIds.push(q!.id)
  }

  // Enroll the employee so the module appears in the kiosk. The kiosk loader
  // calls getKioskModules which fetches from the default curriculum.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (sb as any).from('training_enrollments').upsert(
    { employee_id: employeeId, curriculum_id: curr.id },
    { onConflict: 'employee_id,curriculum_id', ignoreDuplicates: true },
  )
})

test.afterAll(async () => {
  const sb = admin()
  // Clean up in child-first order (FK constraints).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sba = sb as any
  if (examId) await sba.from('training_exam_attempts').delete().eq('exam_id', examId)
  if (qIds.length) await sba.from('training_exam_questions').delete().in('id', qIds)
  if (examId) await sba.from('training_exams').delete().eq('id', examId)
  if (guideLessonId) await sba.from('training_lesson_progress').delete().eq('lesson_id', guideLessonId)
  if (moduleId) await sba.from('training_lessons').delete().eq('module_id', moduleId)
  if (moduleId) await sba.from('training_modules').delete().eq('id', moduleId)
  // Kiosk sessions for this employee (cascade would handle attempts but
  // be explicit so the delete order is safe even without cascade).
  if (employeeId) await sba.from('training_kiosk_sessions').delete().eq('employee_id', employeeId)
})

test('operator runs a supervised kiosk session with exam', async ({ page }) => {
  // ── 1. Navigate to /kiosk ──
  await page.goto('/kiosk')
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('heading', { name: 'Training kiosk' })).toBeVisible({ timeout: 30_000 })
  await page.screenshot(SHOT('1-landing'))

  // ── 2. Pick the seeded employee via EmployeePicker ──
  // The picker has placeholder "Search guard by name or code…".
  // We search by the guard's full name: a short prefix such as 'E2E ' matches many seeded rows and the picker returns only the first 20 by name.
  const searchQuery = employeeName
  await page.getByPlaceholder('Search guard by name or code…').fill(searchQuery)

  // Results appear as <button> elements in a dropdown <ul>. Each result
  // shows full_name in a <p> element inside the button. We wait for any
  // result then click the one matching our employee's full name.
  await expect(page.getByRole('button', { name: new RegExp(employeeName, 'i') }).first()).toBeVisible({ timeout: 10_000 })
  await page.getByRole('button', { name: new RegExp(employeeName, 'i') }).first().click()
  await page.screenshot(SHOT('2-picked'))

  // ── 3. Start session ──
  // KioskStation renders: `Start session for ${picked.full_name}` when a guard is picked.
  const startBtn = page.getByRole('button', { name: new RegExp(`Start session for ${employeeName}`, 'i') })
  await expect(startBtn).toBeEnabled({ timeout: 5_000 })
  await startBtn.click()

  // After session start, heading shows "Supervised session"
  await expect(page.getByText(/Supervised session/i)).toBeVisible({ timeout: 15_000 })
  await page.screenshot(SHOT('3-session-started'))

  // ── 4. Mark the guide lesson done ──
  // Scope ALL module-level actions to the SEEDED module's card — the default
  // curriculum may contain other published modules with their own lessons/exams,
  // so a global selector resolves to multiple elements (strict-mode violation)
  // and could drive the wrong module (breaking the examId DB assertion).
  const moduleCard = page.locator('article').filter({ hasText: MODULE_TITLE })
  await expect(moduleCard).toBeVisible({ timeout: 10_000 })

  // Lesson shows a "Mark done" button (type: 'guide' → not acknowledgement).
  const markDoneBtn = moduleCard.getByRole('button', { name: /Mark done/i }).first()
  await expect(markDoneBtn).toBeVisible({ timeout: 10_000 })
  await markDoneBtn.click()

  // After marking done, the lesson shows "Done ✓" text (the button disappears).
  await expect(moduleCard.getByText(/Done ✓/i)).toBeVisible({ timeout: 10_000 })
  await page.screenshot(SHOT('4-lesson-done'))

  // ── 5. Start supervised exam (seeded module) → confirm supervision ──
  const startExamBtn = moduleCard.getByRole('button', { name: /Start supervised exam/i })
  await expect(startExamBtn).toBeVisible({ timeout: 10_000 })
  await startExamBtn.click()

  // Supervision confirmation dialog appears
  await expect(page.getByText(/Confirm supervision/i)).toBeVisible({ timeout: 5_000 })
  await page.screenshot(SHOT('5-exam-confirm'))

  // Click the "I'm supervising — start" button
  await page.getByRole('button', { name: /I'm supervising — start/i }).click()

  // ── 6. Answer drawn questions ──
  // ExamRunner shows a "Question 1 of N" header. Read N up front and loop
  // deterministically — clicking Next for all but the last question, Submit on
  // the last. (Avoid isEnabled()/isVisible() probes on not-yet-present buttons:
  // they auto-wait the full timeout before resolving and blow the test budget.)
  const header = page.getByText(/Question 1 of \d+/i)
  await expect(header).toBeVisible({ timeout: 15_000 })
  const total = Number((await header.textContent())?.match(/of\s+(\d+)/i)?.[1] ?? '1')
  await page.screenshot(SHOT('6-exam-running-q1'))

  for (let i = 0; i < total; i++) {
    // Pick option A ("Correct") on the current question (one question shown at a time).
    const firstOption = page.getByRole('button', { name: /^A\.\s*Correct/i }).first()
    await expect(firstOption).toBeVisible({ timeout: 10_000 })
    await firstOption.click()
    if (i < total - 1) {
      await page.getByRole('button', { name: /^Next$/i }).click()
    } else {
      await page.getByRole('button', { name: /submit exam/i }).click()
    }
  }
  // The exam result line shown by KioskStation: "{Passed|Not yet} — {pct}% (c/t)".
  // Anchor on the " — <pct>%" suffix so we match ONLY that summary line and not
  // the separate "Exam passed ✓" module badge (which also contains "passed" and
  // would otherwise make /Passed|Not yet/i a strict-mode violation — 2 matches).
  await expect(page.getByText(/(Passed|Not yet)\s*[—-]\s*\d+%/i)).toBeVisible({ timeout: 15_000 })
  await page.screenshot(SHOT('7-exam-done'))

  // ── 7. DB assertions ──
  const sb = admin()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: attempt } = await (sb as any)
    .from('training_exam_attempts')
    .select('id, supervised_by, kiosk_session_id, submitted_at')
    .eq('exam_id', examId)
    .eq('employee_id', employeeId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  expect(attempt).not.toBeNull()
  // supervised_by = the operator (admin) user id — must be non-null
  expect(attempt!.supervised_by).not.toBeNull()
  // kiosk_session_id — must be non-null (set by draw_training_exam_kiosk)
  expect(attempt!.kiosk_session_id).not.toBeNull()
  // submitted_at — must be non-null (set by scoreKioskExam)
  expect(attempt!.submitted_at).not.toBeNull()
})

import { test, expect } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import fs from 'fs'
import path from 'path'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// Self-skip when no seeded guard fixture is configured (keeps CI green where
// the E2E_TEST_GUARD_EMAIL secret isn't set — the guard.json is then empty).
const GUARD_STATE = path.join(__dirname, '.auth', 'guard.json')
const hasGuardFixture = (() => {
  try {
    const s = JSON.parse(fs.readFileSync(GUARD_STATE, 'utf8'))
    return Array.isArray(s.cookies) && s.cookies.length > 0
  } catch {
    return false
  }
})()

// A page a guard can open that the training gate DOES cover. middleware.ts only skips the gate for isDutySafePath()
// prefixes (training, reports/guard, settings, notifications, documents) and bounces /dashboard/admin/* for non-admins, so
// the old admin master-lists target never reached the gate. Beyond-12-Hours lists a guard's own submissions (roles
// 'guard' pass its role check) and is not duty-safe.
const GATED_PAGE = '/dashboard/reports/beyond-12-hours'
const GATED_URL = /\/dashboard\/reports\/beyond-12-hours/

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

test.describe('Training completion gate', () => {
  test.skip(!hasGuardFixture, 'No seeded guard fixture (set E2E_TEST_GUARD_EMAIL).')
  test.use({ storageState: GUARD_STATE })
  // The cases flip the GLOBAL training.gate_mode and this guard's enrolment: they must not interleave.
  test.describe.configure({ mode: 'serial' })

  // Lazily initialised so the admin() URL-guard doesn't throw at collection
  // time when env vars are absent (the describe-level skip protects at
  // runtime, but module-scope calls execute before skip is evaluated).
  let sb: ReturnType<typeof admin>
  let employeeId = ''
  let priorStatus = ''
  let curriculumId = ''
  let hadEnrollment = false
  let priorEnrollmentStatus = ''

  test.beforeAll(async () => {
    sb = admin()
    const email = process.env.E2E_TEST_GUARD_EMAIL!
    // Resolve auth user → employee.
    const { data: users } = await sb.auth.admin.listUsers()
    const u = users.users.find((x) => x.email?.toLowerCase() === email.toLowerCase())
    if (!u) throw new Error(`[e2e] no auth user for ${email}`)
    const { data: emp } = await sb
      .from('employees').select('id, status')
      .or(`user_id.eq.${u.id},linked_user_ids.cs.{${u.id}}`).limit(1).single()
    employeeId = emp!.id
    priorStatus = emp!.status

    const { data: cur } = await sb.from('training_curricula').select('id').eq('is_default', true).single()
    curriculumId = cur!.id

    // Force the guard into the in-process cohort with an incomplete enrollment.
    await sb.from('employees').update({ status: 'new_guard' }).eq('id', employeeId)
    const { data: existing } = await sb
      .from('training_enrollments').select('status')
      .eq('employee_id', employeeId).eq('curriculum_id', curriculumId).maybeSingle()
    if (existing) {
      hadEnrollment = true
      priorEnrollmentStatus = existing.status
      await sb.from('training_enrollments')
        .update({ status: 'in_progress' })
        .eq('employee_id', employeeId).eq('curriculum_id', curriculumId)
    } else {
      await sb.from('training_enrollments')
        .insert({ employee_id: employeeId, curriculum_id: curriculumId, status: 'in_progress' })
    }
  })

  test.afterAll(async () => {
    await sb.from('app_settings').upsert({ key: 'training.gate_mode', value: 'soft' }, { onConflict: 'key' })
    if (employeeId) await sb.from('employees').update({ status: priorStatus }).eq('id', employeeId)
    if (employeeId && curriculumId) {
      if (hadEnrollment) {
        await sb.from('training_enrollments').update({ status: priorEnrollmentStatus })
          .eq('employee_id', employeeId).eq('curriculum_id', curriculumId)
      } else {
        await sb.from('training_enrollments').delete()
          .eq('employee_id', employeeId).eq('curriculum_id', curriculumId)
      }
    }
  })

  async function setMode(mode: 'off' | 'soft' | 'hard') {
    await sb.from('app_settings').upsert({ key: 'training.gate_mode', value: mode }, { onConflict: 'key' })
  }

  test('HARD: general /dashboard redirects to /dashboard/training, but soundoff loads', async ({ page }) => {
    await setMode('hard')
    await page.goto(GATED_PAGE) // a general, non-duty page the guard can open
    await page.waitForLoadState('networkidle')
    await expect(page).toHaveURL(/\/dashboard\/training/)
    // Duty surface stays reachable even when locked.
    await page.goto('/dashboard/reports/guard/soundoff')
    await page.waitForLoadState('networkidle')
    await expect(page).toHaveURL(/\/dashboard\/reports\/guard\/soundoff/)
  })

  test('SOFT: banner renders, navigation is free', async ({ page }) => {
    await setMode('soft')
    await page.goto(GATED_PAGE)
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('status').filter({ hasText: /onboarding training/i })).toBeVisible()
    // not redirected
    await expect(page).toHaveURL(GATED_URL)
  })

  test('OFF: no banner, no redirect', async ({ page }) => {
    await setMode('off')
    await page.goto(GATED_PAGE)
    await page.waitForLoadState('networkidle')
    await expect(page).toHaveURL(GATED_URL)
    await expect(page.getByText(/onboarding training/i)).toHaveCount(0)
  })

  test('COMPLETE guard: no redirect even in hard mode', async ({ page }) => {
    await sb.from('training_enrollments').update({ status: 'complete' })
      .eq('employee_id', employeeId).eq('curriculum_id', curriculumId)
    await setMode('hard')
    await page.goto(GATED_PAGE)
    await page.waitForLoadState('networkidle')
    await expect(page).toHaveURL(GATED_URL)
    // restore incomplete for afterAll symmetry
    await sb.from('training_enrollments').update({ status: 'in_progress' })
      .eq('employee_id', employeeId).eq('curriculum_id', curriculumId)
  })
})

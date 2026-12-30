import { beforeEach, describe, expect, it, vi } from 'vitest'

// A training read that comes back with a database error must reject with TrainingReadError.
// Without it the loaders treated the empty result as "no progress": the home showed 0% with
// every module on "Start", the exam page said "Finish all lessons", My records said "No
// training activity yet".

type Table = { many?: unknown[]; one?: unknown }
const h = vi.hoisted(() => ({
  session: { tables: {} as Record<string, { many?: unknown[]; one?: unknown }>, errors: [] as string[] },
  admin: { tables: {} as Record<string, { many?: unknown[]; one?: unknown }>, errors: [] as string[] },
  adminSelects: [] as string[],
  historyError: false,
}))

function fakeClient(state: { tables: Record<string, Table>; errors: string[] }, selects?: string[]) {
  return {
    from: (table: string) => {
      let single = false
      const chain: any = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => {
              if (state.errors.includes(table)) return Promise.resolve({ data: null, error: { message: 'db text' } }).then(res)
              const t = state.tables[table] ?? {}
              return Promise.resolve({ data: single ? (t.one ?? null) : (t.many ?? []), error: null }).then(res)
            }
          }
          return (...a: unknown[]) => {
            if (prop === 'maybeSingle' || prop === 'single') single = true
            if (prop === 'select') selects?.push(`${table}: ${a[0]}`)
            return chain
          }
        },
      })
      return chain
    },
  }
}

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient(h.session) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient(h.admin, h.adminSelects) }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: async () => ({ id: 'u-1' }),
  getMyEmployeeId: async () => 'emp-1',
  getMyActiveRoles: async () => ['guard'],
}))
vi.mock('@/lib/experience/employment-history-load', () => ({
  loadEmploymentHistory: async () => {
    if (h.historyError) {
      const { EmploymentHistoryReadError } = await import('@/lib/experience/employment-history-read-error')
      throw new EmploymentHistoryReadError('employee_employment_episodes')
    }
    return { employments: [], totalDays: null, allDated: false, hasPrior: false }
  },
}))
vi.mock('@/lib/training/cadence-context', () => ({ loadCadenceContextOrDefaults: async () => ({ cadenceFor: () => ({ value: null, unit: null, source: 'module' }) }) }))
vi.mock('@/lib/training/settings', () => ({ getRefresherDueSoonDays: async () => 14 }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-09-10' }))

import { getGuardPortalHome, getGuardEmploymentHistory, getExamIntro, getGuardRecords, getLessonForGuard, resolveTarget } from '../loader'
import { TrainingReadError } from '@/lib/training/read-error'

const MODULE_ID = '00000000-0000-4000-8000-000000000001'

beforeEach(() => {
  h.session.errors = []
  h.admin.errors = []
  h.historyError = false
  h.adminSelects.length = 0
  h.admin.tables = {
    employees: { one: { detachment_id: null } },
    training_curricula: { one: { id: 'c-1' }, many: [{ id: 'c-1' }] },
  }
  h.session.tables = {
    employees: { one: { id: 'emp-1', full_name: 'Test Guard', guard_code: null, position: 'Guard', status: 'on_duty', start_date: null, detachment_id: null, detachments: null } },
    training_curricula: { many: [{ id: 'c-1', name: 'Core', description: null, is_default: true }] },
    training_modules: {
      many: [{ id: 'm-1', curriculum_id: 'c-1', title: 'Fire Safety', is_required: true, version: 1 }],
      one: { id: 'm-1', title: 'Fire Safety', status: 'published' },
    },
    training_lessons: { many: [{ id: 'l-1', module_id: 'm-1', type: 'text', title: 'Intro', position: 1 }] },
    training_exams: {
      many: [{ id: 'x-1', module_id: 'm-1', pass_pct: 80 }],
      one: { id: 'x-1', pass_pct: 80, draw_count: 5, time_limit_seconds: null, attempts_before_alert: 3, show_answers_policy: 'never' },
    },
  }
})

describe('training loaders reject on a read error', () => {
  it('home: a failed progress read rejects (never 0% with every module "Start")', async () => {
    h.session.errors = ['training_lesson_progress']
    await expect(getGuardPortalHome()).rejects.toBeInstanceOf(TrainingReadError)
  })

  it('home: the same data without an error loads', async () => {
    const home = await getGuardPortalHome()
    expect(home?.curricula).toHaveLength(1)
  })

  it('home: a failed curricula read rejects (never "Your training isn\'t ready yet")', async () => {
    h.session.errors = ['training_curricula']
    await expect(getGuardPortalHome()).rejects.toBeInstanceOf(TrainingReadError)
  })

  // An employment-history read error used to give an empty history ("no prior service"); the training pages
  // now get the same TrainingReadError as every other read here and show the load alert.
  it('an employment-history read error rejects the home and the records history with TrainingReadError', async () => {
    h.historyError = true
    await expect(getGuardPortalHome()).rejects.toBeInstanceOf(TrainingReadError)
    await expect(getGuardEmploymentHistory()).rejects.toBeInstanceOf(TrainingReadError)
  })

  it('exam intro: a failed progress read rejects (never "Finish all lessons")', async () => {
    h.session.errors = ['training_lesson_progress']
    await expect(getExamIntro(MODULE_ID)).rejects.toBeInstanceOf(TrainingReadError)
  })

  it('records: a failed progress read rejects (never "No training activity yet")', async () => {
    h.session.errors = ['training_lesson_progress']
    await expect(getGuardRecords()).rejects.toBeInstanceOf(TrainingReadError)
  })

  // A malformed id used to be a clean 404 (no row). Its UUID-cast read now errors, which would show a
  // "check your connection" Retry that can never work.
  it('a malformed lesson or module id is "not found" (null), never a read error', async () => {
    h.session.errors = ['training_lessons', 'training_modules']
    await expect(getLessonForGuard('not-a-uuid')).resolves.toBeNull()
    await expect(getExamIntro('not-a-uuid')).resolves.toBeNull()
  })

  it('an admin\'s malformed ?as= id resolves to no target', () => {
    expect(resolveTarget({ employeeId: 'e-1', isAdmin: true }, 'nope')).toEqual({ employeeId: null, preview: true })
  })
})

// After the office unpublishes a module, the guard's own session reads no lesson, exam or module of it (#652).
describe('records in an unpublished module', () => {
  beforeEach(() => {
    const at = (day: number) => `2026-09-0${day}T00:00:00Z`
    h.session.tables = {
      training_lesson_progress: { many: [
        { lesson_id: 'l-1', completed_at: at(1), status: 'completed', training_lessons: null },
        { lesson_id: 'l-2', completed_at: at(2), status: 'completed', training_lessons: null },
      ] },
      training_acknowledgements: { many: [{ lesson_id: 'l-2', ack_at: at(2), signature_text: 'Test Guard', training_lessons: null }] },
      training_exam_attempts: { many: [{ exam_id: 'x-1', score_pct: 90, passed: true, submitted_at: at(3), training_exams: null }] },
    }
    h.admin.tables = {
      training_lessons: { many: [
        { id: 'l-1', title: 'Intro', type: 'text', module_id: 'm-1' },
        { id: 'l-2', title: 'House rules', type: 'acknowledgement', module_id: 'm-1' },
      ] },
      training_exams: { many: [{ id: 'x-1', module_id: 'm-1' }] },
      training_modules: { many: [{ id: 'm-1', title: 'Fire Safety' }] },
    }
  })

  // The failures caught: finished work loses its names, a signed lesson is listed twice, an exam loses its module; and the
  // service-role read widens to lesson content the guard may no longer open.
  it('names each record once, reading names and types only with the service role', async () => {
    const rows = await getGuardRecords()
    expect(rows.map((r) => [r.kind, r.lessonTitle, r.moduleTitle])).toEqual([
      ['exam', 'Fire Safety', 'Fire Safety'],
      ['acknowledgement', 'House rules', 'Fire Safety'],
      ['lesson', 'Intro', 'Fire Safety'],
    ])
    expect([...h.adminSelects].sort()).toEqual([
      'training_exams: id, module_id',
      'training_lessons: id, title, type, module_id',
      'training_modules: id, title',
    ])
  })
})

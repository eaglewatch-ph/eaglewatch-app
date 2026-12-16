import { beforeEach, describe, expect, it, vi } from 'vitest'

// A training read that comes back with a database error must reject with TrainingReadError.
// Without it the loaders treated the empty result as "no progress": the home showed 0% with
// every module on "Start", the exam page said "Finish all lessons", My records said "No
// training activity yet".

type Table = { many?: unknown[]; one?: unknown }
const h = vi.hoisted(() => ({
  session: { tables: {} as Record<string, { many?: unknown[]; one?: unknown }>, errors: [] as string[] },
  admin: { tables: {} as Record<string, { many?: unknown[]; one?: unknown }>, errors: [] as string[] },
  historyError: false,
}))

function fakeClient(state: { tables: Record<string, Table>; errors: string[] }) {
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
          return (..._a: unknown[]) => { if (prop === 'maybeSingle' || prop === 'single') single = true; return chain }
        },
      })
      return chain
    },
  }
}

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient(h.session) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient(h.admin) }))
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

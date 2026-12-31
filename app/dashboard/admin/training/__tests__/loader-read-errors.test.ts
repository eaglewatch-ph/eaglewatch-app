import { beforeEach, describe, expect, it, vi } from 'vitest'

// A Curricula page read that does not come back must reject. Without it the loader treated the empty result as real:
// "No curriculum found", "No modules yet", modules with no exam (inviting a second import), "No targets yet",
// "Reaches 0 guards", an empty client picker.

type Query = { table: string; select: string; head: boolean; in: string | null }
type Reply = { data: unknown; error: unknown; status: number; count?: number }
const h = vi.hoisted(() => ({
  fail: null as null | { when: (q: Query) => boolean; reply: Reply },
  queries: [] as Query[],
}))

const ROWS: Record<string, unknown[]> = {
  training_curricula: [{ id: 'c-1', name: 'Core' }],
  training_modules: [{ id: 'm-1', title: 'Fire safety' }],
  training_lessons: [{ id: 'l-1', module_id: 'm-1' }],
  training_exams: [{ id: 'x-1', module_id: 'm-1' }],
  training_exam_questions: [{ id: 'q-1', exam_id: 'x-1' }],
  training_curriculum_assignments: [
    { detachment_id: 'd-1', client_id: null, position: null, detachments: { name: 'Post one' } },
    { detachment_id: null, client_id: 'cl-1', position: null, clients: { name: 'Client one' } },
    { detachment_id: null, client_id: null, position: 'Safety Marshal' },
  ],
  training_cadence_overrides: [],
  detachment_supervisors: [{ employee_id: 'e-1', position: 'Safety Marshal' }],
  detachments: [{ id: 'd-2' }],
  employees: [{ id: 'e-1' }],
  clients: [{ id: 'cl-1', name: 'Client one' }],
}

function fakeClient() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) },
    from: (table: string) => {
      const q: Query = { table, select: '', head: false, in: null }
      let from = 0 // like PostgREST: at most 1,000 rows a response, .range() picks which
      const chain: any = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') {
            return (res: (v: Reply) => unknown, rej: (e: unknown) => unknown) => {
              h.queries.push(q)
              const reply: Reply = h.fail?.when(q) ? h.fail.reply : { data: (ROWS[table] ?? []).slice(from, from + 1000), error: null, status: 200, count: 1 }
              return Promise.resolve(reply).then(res, rej)
            }
          }
          return (...args: unknown[]) => {
            if (prop === 'select') { q.select = String(args[0]); q.head = !!(args[1] as { head?: boolean } | undefined)?.head }
            if (prop === 'in') q.in = String(args[0])
            if (prop === 'range') from = args[0] as number
            return chain
          }
        },
      })
      return chain
    },
  }
}

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true, access: { isAdmin: true } }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'rate limited' }) }))

import { previewCadenceClear, previewCadenceImpact } from '../actions'
import { getAllClients, getAllCurricula, getCurriculumAssignments, getModulesWithDetail } from '../loader'

const curricula = () => getAllCurricula()
const modules = () => getModulesWithDetail('c-1')
const assignments = () => getCurriculumAssignments('c-1')
const clients = () => getAllClients()
const table = (name: string) => (q: Query) => q.table === name

const reads: [string, () => Promise<unknown>, (q: Query) => boolean][] = [
  ['curricula', curricula, table('training_curricula')],
  ['modules', modules, table('training_modules')],
  ['lessons', modules, table('training_lessons')],
  ['exams', modules, table('training_exams')],
  ['questions', modules, table('training_exam_questions')],
  ['assignment targets', assignments, table('training_curriculum_assignments')],
  ['cadence overrides', assignments, table('training_cadence_overrides')],
  ['module titles', assignments, (q) => q.table === 'training_modules' && !q.head],
  ['published module count', assignments, (q) => q.table === 'training_modules' && q.head],
  ['position holders', assignments, (q) => q.table === 'detachment_supervisors' && q.select.includes('position')],
  ['active holders', assignments, (q) => q.table === 'employees' && q.in === 'id'],
  ['reach: client stores', assignments, table('detachments')],
  ['reach: guards at the stores', assignments, (q) => q.table === 'employees' && q.in === 'detachment_id'],
  ['reach: position holders', assignments, (q) => q.table === 'detachment_supervisors' && q.select === 'employee_id'],
  ['clients', clients, table('clients')],
]

const replies: [string, Reply][] = [
  ['a database error', { data: null, error: { message: 'db text', code: 'XX000' }, status: 500 }],
  ['an error-less status 0 reply', { data: null, error: null, status: 0 }],
]

beforeEach(() => {
  h.fail = null
  h.queries = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('curricula page loaders reject on a lost read', () => {
  it.each(reads.flatMap(([name, load, when]) => replies.map(([kind, reply]) => [name, kind, load, when, reply] as const)))(
    '%s: %s rejects', async (_name, _kind, load, when, reply) => {
      h.fail = { when, reply }
      await expect(load()).rejects.toThrow()
    })

  // Catches a curriculum with many targets showing, and counting the reach of, only the first 1,000.
  it('returns every assignment target when there are more than 1,000', async () => {
    const before = ROWS.training_curriculum_assignments
    ROWS.training_curriculum_assignments = Array.from({ length: 1001 }, (_, i) => (
      { id: `a-${i}`, detachment_id: `d-${i}`, client_id: null, position: null, detachments: { name: `Post ${i}` } }))
    try {
      expect((await getCurriculumAssignments('c-1')).detachments).toHaveLength(1001)
    } finally {
      ROWS.training_curriculum_assignments = before
    }
  })

  it('the same data without an error loads', async () => {
    await expect(curricula()).resolves.toHaveLength(1)
    await expect(modules()).resolves.toMatchObject([{ id: 'm-1', exam: { id: 'x-1' }, questionCount: 1 }])
    await expect(assignments()).resolves.toMatchObject({ reachCount: 1, hasPublishedRequiredModule: true })
    await expect(clients()).resolves.toHaveLength(1)
  })
})

// The preview's counts are printed beside Apply as facts: a lost read must not answer ok with 0 (or too few) guards.
describe('refresher change preview', () => {
  const preview = () => previewCadenceImpact({ curriculumId: 'c-1', clientId: 'cl-1', mode: 'never' })
  const previewReads = ['detachments', 'training_module_completions', 'app_settings']

  it.each(previewReads.flatMap((name) => replies.map(([kind, reply]) => [name, kind, reply] as const)))(
    '%s: %s returns a retry message, not counts', async (name, _kind, reply) => {
      h.fail = { when: table(name), reply }
      await expect(preview()).resolves.toEqual(
        { ok: false, error: 'The preview could not be loaded. Nothing was changed. Try again.' })
    })

  it('counts every guard when there are more than 1,000 completions', async () => {
    ROWS.training_module_completions = Array.from({ length: 1001 }, (_, i) => (
      { employee_id: `e-${i}`, completed_at: '2026-01-01T00:00:00Z' }))
    try {
      await expect(preview()).resolves.toMatchObject({ ok: true, data: { affectedGuards: 1001 } })
    } finally {
      delete ROWS.training_module_completions
    }
  })
})

// The box before a clear prints what resumes and who it affects: a lost read must not answer ok with "no guard's due date changes".
describe('refresher clear preview', () => {
  const preview = () => previewCadenceClear({ curriculumId: 'c-1', clientId: 'cl-1' })
  const previewReads = ['detachments', 'training_module_completions', 'training_modules', 'training_cadence_overrides', 'app_settings']

  it.each(previewReads.flatMap((name) => replies.map(([kind, reply]) => [name, kind, reply] as const)))(
    '%s: %s returns a retry message, not counts', async (name, _kind, reply) => {
      h.fail = { when: table(name), reply }
      await expect(preview()).resolves.toEqual(
        { ok: false, error: 'The preview could not be loaded. Nothing was changed. Try again.' })
    })

  // Catches the box opening for a setting somebody else already removed.
  it('says so when the setting is already gone', async () => {
    await expect(preview()).resolves.toEqual(
      { ok: false, error: 'That refresher setting was already removed. Nothing was changed. Reload the page to see the current settings.' })
  })

  // Catches the reads dropping the module or detachment of a completion, which answers "no guard's due date changes" for a clear
  // that makes guards overdue.
  it('counts from the stored rows', async () => {
    const before = { modules: ROWS.training_modules, overrides: ROWS.training_cadence_overrides }
    ROWS.training_modules = [{ id: 'm-1', refresher_interval_value: 6, refresher_interval_unit: 'months' }]
    ROWS.training_cadence_overrides = [{
      id: 'o-1', curriculum_id: 'c-1', module_id: null, detachment_id: null, client_id: 'cl-1',
      mode: 'never', refresher_interval_value: null, refresher_interval_unit: null,
    }]
    ROWS.training_module_completions = [
      { employee_id: 'e-1', module_id: 'm-1', completed_at: '2020-01-01T00:00:00Z', employees: { detachment_id: 'd-2' } },
    ]
    try {
      await expect(preview()).resolves.toEqual({ ok: true, data: {
        affectedGuards: 1, dueNow: 0, overdueNow: 1, resumes: [{ value: 6, unit: 'months', source: 'module', modules: 1 }],
        expected: { id: 'o-1', mode: 'never', value: null, unit: null,
          impact: { affectedGuards: 1, dueNow: 0, overdueNow: 1, resumes: [{ value: 6, unit: 'months', source: 'module', modules: 1 }] } },
      } })
      // The fake answers with whole rows whatever was asked for, so the columns the count needs are checked here.
      const asked = h.queries.find((q) => q.table === 'training_module_completions')!.select
      expect(asked).toMatch(/\bmodule_id\b/)
      expect(asked).toMatch(/employees!inner\([^)]*\bdetachment_id\b/)
      // Without the row id the box cannot say which setting it judged, and every clear is refused.
      expect(h.queries.find((q) => q.table === 'training_cadence_overrides')!.select).toMatch(/\bid\b/)
    } finally {
      ROWS.training_modules = before.modules
      ROWS.training_cadence_overrides = before.overrides
      delete ROWS.training_module_completions
    }
  })
})

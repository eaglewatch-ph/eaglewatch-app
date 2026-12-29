import { describe, it, expect, vi } from 'vitest'
import { loadTrainingDashboard } from './dashboard-loader'

const { from } = vi.hoisted(() => ({ from: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from }) }))

// 60 guards, so the employee read takes two chunks of 50.
const IDS = Array.from({ length: 60 }, (_, i) => `e${i}`)
const TABLES: Record<string, Record<string, unknown>[]> = {
  v_training_required_complete: IDS.map((id) => ({ employee_id: id, curriculum_id: 'c1', assigned_at: '2026-06-01T00:00:00Z', enrollment_status: 'in_progress' })),
  employees: IDS.map((id) => ({ id, full_name: `Guard ${id}`, status: 'on_duty' })),
  training_curricula: [{ id: 'c1', name: 'Default' }],
  training_modules: [{ id: 'm1', curriculum_id: 'c1', title: 'Attendance', position: 1 }],
  training_lessons: [{ id: 'l1', module_id: 'm1', type: 'text' }],
}

type Read = { table: string; ids?: string[]; single: boolean }

/** Every read answers from TABLES, except the ones `broken` picks: those answer with an error, as PostgREST does. */
function stub(broken: (read: Read) => boolean) {
  from.mockImplementation((table: string) => {
    let ids: string[] | undefined
    const answer = (single: boolean) => {
      if (broken({ table, ids, single })) return { data: null, error: { message: 'boom' }, status: 500 }
      const all = TABLES[table] ?? []
      const rows = table === 'employees' && ids ? all.filter((r) => ids!.includes(r.id as string)) : all
      return { data: single ? rows[0] : rows, count: rows.length, error: null, status: 200 }
    }
    const query = {
      select: () => query, eq: () => query, order: () => query, limit: () => query,
      in: (_column: string, values: string[]) => { ids = values; return query },
      maybeSingle: async () => answer(true),
      range: async () => answer(false),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(answer(false)).then(resolve),
    }
    return query
  })
}

const load = () => loadTrainingDashboard({ scopeDetachmentIds: null, now: new Date('2026-06-10T00:00:00Z') })

describe('loadTrainingDashboard: a read that did not load', () => {
  // The failures caught: the page said "No required curriculum published yet" over a full roster; guards of a lost chunk were named "—" with
  // status "unknown" (an office record then sat on the guard roster); lost lessons made a module read Complete with nothing done.
  it.each<[string, (read: Read) => boolean]>([
    ['the default curriculum', (r) => r.table === 'training_curricula' && r.single],
    ['one chunk of employees', (r) => r.table === 'employees' && !!r.ids?.includes('e55')],
    ['a chunk of lessons', (r) => r.table === 'training_lessons'],
  ])('rejects when %s does not load', async (_name, broken) => {
    stub(() => false)
    await expect(load()).resolves.toMatchObject({ noRequiredCurriculum: false })
    stub(broken)
    await expect(load()).rejects.toThrow()
  })
})

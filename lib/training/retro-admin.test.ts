// lib/training/retro-admin.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  aggregateRetroImpact, getAssignmentTrainingWarnings, getRetroCurricula, getRetroEnforcementImpact,
  getRetroExemptions, getRetroLockPreview, getRetroSwitchBasis, type RetroGuardEval,
} from './retro-admin'
import { countGatedIncomplete } from './gate-server'

// What each table (or the counts RPC) answers. A read pages with range(), so the stub slices like PostgREST does.
type Reply = { data: unknown; error: unknown; status: number }
const db = vi.hoisted(() => ({ replies: {} as Record<string, unknown>, ors: [] as unknown[][], filters: [] as unknown[][], tables: [] as string[] }))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      db.tables.push(table)
      const reply = () => (db.replies[table] ?? { data: [], error: null, status: 200 }) as Reply
      let window: [number, number] | null = null
      const query: Record<string, unknown> = {
        range: (from: number, to: number) => { window = [from, to]; return query },
        then: (resolve: (v: unknown) => unknown) => {
          const r = reply()
          const data = window && Array.isArray(r.data) ? r.data.slice(window[0], window[1] + 1) : r.data
          return Promise.resolve({ ...r, data }).then(resolve)
        },
      }
      for (const m of ['select', 'is', 'not', 'order']) query[m] = () => query
      // The stub does not filter: what a read asks for is recorded instead.
      for (const m of ['eq', 'in']) query[m] = (...args: unknown[]) => { db.filters.push([table, m, ...args]); return query }
      query.or = (...args: unknown[]) => { db.ors.push([table, ...args]); return query }
      return query
    },
    rpc: async () => db.replies.rpc,
  }),
}))

const ev = (over: Partial<RetroGuardEval>): RetroGuardEval => ({
  employeeId: 'e', fullName: 'G', guardCode: null, detachmentName: null,
  locked: false, withinGrace: false, reason: null, curriculumName: null, graceEndsAt: null, ...over,
})

describe('aggregateRetroImpact', () => {
  it('buckets locked / within-grace / compliant and lists locked guards', () => {
    const r = aggregateRetroImpact([
      ev({ employeeId: '1', locked: true, reason: 'overdue', curriculumName: 'FL' }),
      ev({ employeeId: '2', withinGrace: true, reason: 'incomplete', curriculumName: 'FL' }),
      ev({ employeeId: '3' }), // compliant
    ])
    expect(r.locked).toBe(1)
    expect(r.withinGrace).toBe(1)
    expect(r.compliant).toBe(1)
    expect(r.lockedGuards.map((g) => g.employeeId)).toEqual(['1'])
  })
})

const ok = (data: unknown): Reply => ({ data, error: null, status: 200 })
const LOST: [string, Reply][] = [
  ['an error', { data: null, error: { message: 'boom' }, status: 500 }],
  // A dropped request has no .error.
  ['a dropped request', { data: null, error: null, status: 0 }],
]
const HARD = ok([{ key: 'training.retro_enforcement_mode', value: 'hard' }, { key: 'training.retro_grace_days', value: '14' }])
const enrolled = (n: number) => ok(Array.from({ length: n }, (_, i) => ({
  employee_id: `guard-${i}`, status: 'in_progress', assigned_at: '2026-01-01T00:00:00Z', curriculum_id: 'c1',
  training_curricula: { id: 'c1', name: 'Fire safety', retro_enforced: true, active: true },
  employees: { full_name: `Guard ${i}`, guard_code: null, employee_type: 'guard', status: 'on_duty', detachment_id: 'd1', detachments: null },
})))

describe('a read that does not load', () => {
  beforeEach(() => { db.replies = { app_settings: HARD, training_enrollments: enrolled(1) } })

  // The compliance page showed "0 would be locked" beside a "turn on" button, and the sweep warned exempt sites.
  it.each(['app_settings', 'training_retro_exemptions', 'training_enrollments', 'training_module_completions'])(
    'the impact throws when %s is lost',
    async (table) => {
      for (const [, reply] of LOST) {
        db.replies = { app_settings: HARD, training_enrollments: enrolled(1), [table]: reply }
        await expect(getRetroEnforcementImpact()).rejects.toThrow()
      }
    },
  )

  // The confirm box would have said "nobody more is restricted" over a read that never arrived.
  // (The settings are not read here: the action reads them and hands them in.)
  it.each(['training_retro_exemptions', 'training_enrollments', 'training_module_completions'])(
    'the lock preview throws when %s is lost',
    async (table) => {
      for (const [, reply] of LOST) {
        db.replies = { training_enrollments: enrolled(1), [table]: reply }
        await expect(getRetroLockPreview({ graceDays: 0 }, { retroEnforcementMode: 'hard', retroGraceDays: 14 })).rejects.toThrow()
      }
    },
  )

  // A filing was stamped with no training warning because a lost completions read looked like "nothing overdue".
  it('the filing-time warnings throw when the completions are lost', async () => {
    db.replies.training_module_completions = LOST[0][1]
    await expect(getAssignmentTrainingWarnings(['guard-0'])).rejects.toThrow()
  })

  it.each(LOST)('the curricula and exemption lists throw on %s, never come back empty', async (_name, reply) => {
    db.replies = { training_curricula: reply, training_retro_exemptions: reply }
    await expect(getRetroCurricula()).rejects.toThrow()
    await expect(getRetroExemptions()).rejects.toThrow()
  })

  // Read as empty, the switch to hard would be judged on no curriculum and no exemption.
  it.each(['training_curricula', 'training_retro_exemptions', 'training_modules'])('the switch basis throws when %s is lost', async (table) => {
    for (const [, reply] of LOST) {
      db.replies = { [table]: reply }
      await expect(getRetroSwitchBasis()).rejects.toThrow()
    }
  })

  // The completion-gate card showed "0 in-process guards still incomplete" beside "Hard".
  it.each(LOST)('the completion-gate counts throw on %s, never come back zero', async (_name, reply) => {
    db.replies.rpc = reply
    await expect(countGatedIncomplete()).rejects.toThrow()
  })
})

describe('getRetroEnforcementImpact named roster', () => {
  // The Refreshers lens and the anomaly rule build "who is locked" from this list: names past 200 were read as not locked.
  it('returns every locked guard, past 200', async () => {
    db.replies = { app_settings: HARD, training_enrollments: enrolled(250) }
    const impact = await getRetroEnforcementImpact(new Date('2026-12-30T00:00:00Z'))
    expect(impact.locked).toBe(250)
    expect(impact.lockedGuards).toHaveLength(250)
  })
})

describe('getRetroLockPreview', () => {
  const NOW = new Date('2026-12-30T00:00:00Z')
  const SAVED = { retroEnforcementMode: 'hard', retroGraceDays: 14 } as const
  const SAVED_SOFT = { retroEnforcementMode: 'soft', retroGraceDays: 14 } as const
  const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString()
  // One incomplete enrolment: who, on which curriculum, assigned how long ago, at which site.
  const row = (guard: string, curriculum: 'c1' | 'c2', days: number, over: { enforced?: boolean; site?: string } = {}) => ({
    employee_id: guard, status: 'in_progress', assigned_at: daysAgo(days), curriculum_id: curriculum,
    training_curricula: { id: curriculum, name: curriculum, retro_enforced: over.enforced ?? curriculum === 'c1', active: true },
    employees: { full_name: guard, guard_code: null, employee_type: 'guard', status: 'on_duty', detachment_id: over.site ?? 'd1', detachments: null },
  })

  // Without the second arm the proposed curriculum is never read, so the box says nobody more is restricted before a tick that locks guards.
  it('reads the proposed curriculum beside the enforced ones, and only for a curriculum change', async () => {
    db.replies = { app_settings: HARD, training_enrollments: ok([row('g', 'c2', 60)]) }
    const widened = ['training_enrollments', 'retro_enforced.eq.true,id.eq.c2', { referencedTable: 'training_curricula' }]
    db.ors.length = 0
    await getRetroLockPreview({ enforceCurriculumId: 'c2' }, SAVED, NOW)
    expect(db.ors).toContainEqual(widened)
    db.ors.length = 0
    await getRetroLockPreview({ graceDays: 7 }, SAVED, NOW)
    expect(db.ors.filter(([, , opts]) => (opts as { referencedTable?: string }).referencedTable === 'training_curricula')).toEqual([])
  })

  // The box before ticking a curriculum overstated (a guard already locked counted as one more) or counted exempt sites.
  it('a curriculum not enforced yet: newly locked are only the guards nothing else locks, exempt sites left out', async () => {
    db.replies = {
      app_settings: HARD,
      training_enrollments: ok([
        row('locked-already', 'c1', 60), row('locked-already', 'c2', 60),
        row('new-1', 'c2', 60), row('new-2', 'c2', 60),
        row('in-grace', 'c2', 3),
        row('exempt', 'c2', 60, { site: 'd2' }),
      ]),
      training_retro_exemptions: ok([{ curriculum_id: 'c2', detachment_id: 'd2' }]),
    }
    await expect(getRetroLockPreview({ enforceCurriculumId: 'c2' }, SAVED, NOW)).resolves.toEqual({ locked: 3, newlyLocked: 2 })
  })

  // A card left open after someone else enforced the curriculum promised new restrictions that were already in force.
  it('a curriculum already enforced locks nobody more', async () => {
    db.replies = { app_settings: HARD, training_enrollments: ok([row('g', 'c2', 60, { enforced: true })]) }
    await expect(getRetroLockPreview({ enforceCurriculumId: 'c2' }, SAVED, NOW)).resolves.toEqual({ locked: 1, newlyLocked: 0 })
  })

  // Nobody is locked in Soft or Off, so the switch restricts every guard past grace: counted as locked already, the box says nobody.
  it.each([['soft', 2], ['off', 2], ['hard', 0]])('a switch to hard from %s: %i of the locked guards are newly locked', async (mode, newlyLocked) => {
    db.replies = { training_enrollments: ok([row('long', 'c1', 30), row('over', 'c1', 20), row('in-grace', 'c1', 3)]) }
    await expect(getRetroLockPreview({ switchToHard: basisOf(['c1']) }, { retroEnforcementMode: mode as 'off', retroGraceDays: 14 }, NOW))
      .resolves.toEqual({ locked: 2, newlyLocked })
  })

  // A period changed and changed back between two reads: counted under one period, then compared with and saved under another.
  it('counts under the grace period it is given, not one read again', async () => {
    db.replies = { app_settings: HARD, training_enrollments: ok([row('g', 'c1', 10)]) } // the table says 14 days
    await expect(getRetroLockPreview({ switchToHard: basisOf(['c1']) }, { retroEnforcementMode: 'soft', retroGraceDays: 7 }, NOW))
      .resolves.toEqual({ locked: 1, newlyLocked: 1 })
  })

  // A curriculum named as counted while not enforced would let a tick made after the count through the database check.
  it('the switch basis names only the enforced curricula, every exemption, and the intervals the gate looks at', async () => {
    const exemptions = [{ id: 'x1', curriculum_id: 'c1', detachment_id: 'd1' }, { id: 'x2', curriculum_id: 'c2', detachment_id: 'd2' }]
    const modules = [{ id: 'm1', curriculum_id: 'c1', refresher_interval_value: 90, refresher_interval_unit: 'days' }]
    db.replies = {
      training_curricula: ok([{ id: 'c1', retro_enforced: true }, { id: 'c2', retro_enforced: false }]),
      training_retro_exemptions: ok(exemptions),
      training_modules: ok(modules),
    }
    db.filters.length = 0
    await expect(getRetroSwitchBasis()).resolves.toEqual({ curriculumIds: ['c1'], exemptions, modules })
    // the database refuses on required, published modules: one left out of the basis would refuse every switch
    expect(db.filters).toEqual(expect.arrayContaining([['training_modules', 'eq', 'is_required', true], ['training_modules', 'eq', 'status', 'published']]))
  })

  const basisOf = (curriculumIds: string[], over: { exemptions?: string[]; days?: number } = {}) => ({
    curriculumIds,
    exemptions: (over.exemptions ?? []).map((site, i) => ({ id: `x${i}`, curriculum_id: 'c1', detachment_id: site })),
    modules: [{ id: 'm1', curriculum_id: 'c1', refresher_interval_value: over.days ?? 30, refresher_interval_unit: 'days' }],
  })
  // A finished enrolment whose module was completed 60 days ago; the row's own module says 365 days, another curriculum.
  const finished = (guard: string, site: string) => ({
    ...row(guard, 'c1', 100, { site, enforced: false }), status: 'complete',
  })
  const completion = (guard: string, module = 'm1') => ({
    employee_id: guard, module_id: module, completed_at: daysAgo(60),
    training_modules: { curriculum_id: 'c2', is_required: true, status: 'published', refresher_interval_value: 365, refresher_interval_unit: 'days' },
  })

  // Counted on what the tables said a moment later, then compared with what the basis said: a change made and undone in between got through.
  it('a switch is counted on the basis: its curricula, exemptions and intervals, not the live ones', async () => {
    db.replies = {
      training_enrollments: ok([finished('over', 'd1'), finished('exempt-in-basis', 'd2'), finished('exempt-since', 'd3'), finished('new-module', 'd1')]),
      training_retro_exemptions: ok([{ curriculum_id: 'c1', detachment_id: 'd3' }]),
      training_module_completions: ok([completion('over'), completion('exempt-in-basis'), completion('exempt-since'), completion('new-module', 'm9')]),
    }
    db.filters.length = 0
    await expect(getRetroLockPreview({ switchToHard: basisOf(['c1'], { exemptions: ['d2'] }) }, SAVED_SOFT, NOW))
      .resolves.toEqual({ locked: 2, newlyLocked: 2 })
    expect(db.filters).toContainEqual(['training_enrollments', 'in', 'curriculum_id', ['c1']])
    // A filter on the live curriculum drops a module moved out and back before the write: left uncounted, never refused.
    expect(db.filters.filter(([, , column]) => /retro_enforced|\.active|is_required|\.status|training_modules\.curriculum_id/.test(String(column)))).toEqual([])
  })

  // Read live instead, a curriculum enforced after the basis would be counted although the database is not told about it.
  it('a switch with no enforced curriculum counts nobody and reads no enrolment', async () => {
    db.replies = { training_enrollments: ok([row('g', 'c1', 60)]) }
    db.tables.length = 0
    await expect(getRetroLockPreview({ switchToHard: basisOf([]) }, SAVED_SOFT, NOW)).resolves.toEqual({ locked: 0, newlyLocked: 0 })
    expect(db.tables).toEqual([])
  })

  // The box before shortening the grace period counted every locked guard as a new restriction.
  it('a smaller grace period: newly locked are only the guards the saved period still spares', async () => {
    db.replies = { training_enrollments: ok([row('locked-already', 'c1', 30), row('newly', 'c1', 10), row('in-grace', 'c1', 3)]) }
    await expect(getRetroLockPreview({ graceDays: 7 }, SAVED, NOW)).resolves.toEqual({ locked: 2, newlyLocked: 1 })
  })
})

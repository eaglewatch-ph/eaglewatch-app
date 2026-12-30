// lib/training/__tests__/assignment.test.ts
import { describe, it, expect } from 'vitest'
import { matchAssignedCurricula, resolveVisibleCurriculumIds, resolveAdminCurriculumIds, countGuardsReached } from '@/lib/training/assignment'
import { enrollInTargetedCurricula } from '@/lib/training/enroll'
import { TrainingReadError } from '@/lib/training/read-error'

const DEFAULT = 'cur-default'
const FL = 'cur-fl'
const GADC = 'cur-gadc'
const SHOW_ALL = 'cur-show-all'
const SUP = 'cur-supervisor'

describe('matchAssignedCurricula', () => {
  it('always includes the default curriculum when present', () => {
    expect(matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [], assignments: [],
    })).toEqual([DEFAULT])
  })

  it('omits a null default and returns empty when nothing matches', () => {
    expect(matchAssignedCurricula({
      alwaysOnCurriculumIds: [], detachmentId: 'det-1', clientId: 'cli-1', positions: [], assignments: [],
    })).toEqual([])
  })

  it('includes a detachment-targeted curriculum', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [{ curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out.sort()).toEqual([DEFAULT, FL].sort())
  })

  it('includes a client-targeted curriculum', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [{ curriculumId: FL, detachmentId: null, clientId: 'cli-1', position: null }],
    })
    expect(out.sort()).toEqual([DEFAULT, FL].sort())
  })

  it('does not include a curriculum targeting a different detachment/client', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [
        { curriculumId: FL, detachmentId: 'det-2', clientId: null, position: null },
        { curriculumId: GADC, detachmentId: null, clientId: 'cli-2', position: null },
      ],
    })
    expect(out).toEqual([DEFAULT])
  })

  it('dedupes when one curriculum targets BOTH the guard detachment and its client', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [
        { curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null },
        { curriculumId: FL, detachmentId: null, clientId: 'cli-1', position: null },
      ],
    })
    expect(out).toEqual([DEFAULT, FL])
    expect(out.filter((id) => id === FL)).toHaveLength(1)
  })

  it('handles a null detachment (unassigned guard) — default only', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: null, clientId: null, positions: [],
      assignments: [{ curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out).toEqual([DEFAULT])
  })

  it('does not duplicate the default when an assignment also targets it', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: null, positions: [],
      assignments: [{ curriculumId: DEFAULT, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out).toEqual([DEFAULT])
  })

  it('multiple always-on ids appear in order and are deduped', () => {
    const A = 'cur-a', B = 'cur-b'
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [A, B, A], detachmentId: null, clientId: null, positions: [], assignments: [],
    })
    expect(out).toEqual([A, B])
  })

  it('always-on ids come before matched assignments in the output', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: null, positions: [],
      assignments: [{ curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out).toEqual([DEFAULT, FL])
    expect(out.indexOf(DEFAULT)).toBeLessThan(out.indexOf(FL))
  })

  it('a show_to_all-style extra always-on id is included alongside the default in order', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT, SHOW_ALL], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [{ curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out).toEqual([DEFAULT, SHOW_ALL, FL])
    expect(out.indexOf(DEFAULT)).toBeLessThan(out.indexOf(SHOW_ALL))
    expect(out.indexOf(SHOW_ALL)).toBeLessThan(out.indexOf(FL))
  })

  it('includes a position-targeted curriculum when the guard holds that position', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1',
      positions: ['Detachment Commander'],
      assignments: [{ curriculumId: SUP, detachmentId: null, clientId: null, position: 'Detachment Commander' }],
    })
    expect(out).toEqual([DEFAULT, SUP])
  })

  it('does not include a position-targeted curriculum for a non-holder', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1',
      positions: ['Safety Marshal'],
      assignments: [{ curriculumId: SUP, detachmentId: null, clientId: null, position: 'Detachment Commander' }],
    })
    expect(out).toEqual([DEFAULT])
  })

  it('matches a position target even when the guard has no detachment (office-side)', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [], detachmentId: null, clientId: null,
      positions: ['Security Assistant'],
      assignments: [{ curriculumId: SUP, detachmentId: null, clientId: null, position: 'Security Assistant' }],
    })
    expect(out).toEqual([SUP])
  })

  it('dedupes when a curriculum targets BOTH the detachment and a held position', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1',
      positions: ['Supervisor'],
      assignments: [
        { curriculumId: SUP, detachmentId: 'det-1', clientId: null, position: null },
        { curriculumId: SUP, detachmentId: null, clientId: null, position: 'Supervisor' },
      ],
    })
    expect(out).toEqual([DEFAULT, SUP])
  })
})

// A chainable fake of the service-role client: every builder step returns itself and
// awaiting it yields the table's canned result, so a table can be made to answer with a
// database error.
function fakeAdmin(rows: Record<string, unknown>, errorTables: string[] = []) {
  const upserts: unknown[] = []
  const admin = {
    from: (table: string) => {
      const result = errorTables.includes(table)
        ? { data: null, error: { message: 'db text must never surface' } }
        : { data: rows[table] ?? null, error: null }
      const chain: any = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve(result).then(res)
          if (prop === 'upsert') return (v: unknown) => { upserts.push(v); return Promise.resolve({ error: null }) }
          return () => chain
        },
      })
      return chain
    },
  }
  return { admin, upserts }
}

describe('checked assignment reads', () => {
  it('a failed default-curriculum read throws instead of resolving to "no tracks"', async () => {
    const { admin } = fakeAdmin({ employees: { detachment_id: null } }, ['training_curricula'])
    await expect(resolveVisibleCurriculumIds(admin, 'emp-1')).rejects.toBeInstanceOf(TrainingReadError)
  })

  it('a failed admin curriculum read throws, and carries only a fixed key', async () => {
    const { admin } = fakeAdmin({}, ['training_curricula'])
    const err = await resolveAdminCurriculumIds(admin).catch((e) => e)
    expect(err).toBeInstanceOf(TrainingReadError)
    expect(err.read).toBe('training_curricula')
    expect(err.message).not.toContain('db text')
  })

  it('a read with no rows and no error keeps meaning "none"', async () => {
    const { admin } = fakeAdmin({ employees: { detachment_id: null }, training_curricula: [] })
    await expect(resolveAdminCurriculumIds(admin)).resolves.toEqual([])
  })

  it('enrollInTargetedCurricula returns not-ok after a short read, so the sync is not stamped fresh', async () => {
    const { admin, upserts } = fakeAdmin({ employees: { detachment_id: null } }, ['training_curricula'])
    const out = await enrollInTargetedCurricula(admin, 'emp-1', false)
    expect(out.ok).toBe(false)
    expect(upserts).toHaveLength(0)
  })

  it('enrollInTargetedCurricula rethrows an error that is not a training read error', async () => {
    const admin = { from: () => { throw new Error('boom') } }
    await expect(enrollInTargetedCurricula(admin, 'emp-1', false)).rejects.toThrow('boom')
  })

  // Catches a bigger client reading "Reaches 1000 guards": one response holds at most 1,000 rows.
  it('counts every guard at an assigned site with more than 1,000 of them', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({ id: `emp-${i}` }))
    // Like PostgREST: at most 1,000 rows a response, .range() picks which.
    const admin = {
      from: () => {
        let from = 0
        const chain: any = new Proxy({}, {
          get: (_t, prop) => {
            if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve({ data: rows.slice(from, from + 1000), error: null, status: 200 }).then(res)
            if (prop === 'range') return (start: number) => { from = start; return chain }
            return () => chain
          },
        })
        return chain
      },
    }
    await expect(countGuardsReached(admin, { detachmentIds: ['det-1'], clientIds: [], positions: [] })).resolves.toBe(1001)
  })
})

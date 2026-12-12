// lib/experience/exited-milestones.test.ts
import { describe, it, expect } from 'vitest'
import { exitedContextLookup, reconstructExitedMilestones, type TerminalEpisode } from './exited-milestones'
import { trailing12Months } from './flow'

function episode(p: Partial<TerminalEpisode> & { employee_id: string }): TerminalEpisode {
  return {
    start_date: null, end_date: null, exit_reason: 'resigned', detachment_id: 'det-1',
    ...p,
  }
}

// 12 months ending 2026-07 (oldest -> newest): 2025-08 .. 2026-07.
const MONTHS = trailing12Months('2026-07-21')

describe('reconstructExitedMilestones', () => {
  it('never reconstructs a milestone from a back-out episode — no service happened', () => {
    // Same span as the 5-yr case below, but the exit is a (misfiled) back-out:
    // the guard's SQL-level experience is zero, so proposing a service
    // certificate from this span would contradict the ledger it draws on.
    const ep = episode({ employee_id: 'bo', start_date: '2021-07-04', end_date: '2026-07-20', exit_reason: 'backout' })
    expect(reconstructExitedMilestones([ep], MONTHS)).toHaveLength(0)
  })

  it('keeps a milestone reached before the exit', () => {
    // 5-yr anniversary lands 2026-07-04; guard exited 2026-07-20 (after it).
    const ep = episode({ employee_id: 'a', start_date: '2021-07-04', end_date: '2026-07-20' })
    const rows = reconstructExitedMilestones([ep], MONTHS)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      employeeId: 'a', milestoneYears: 5, anniversaryDate: '2026-07-04',
      monthKey: '2026-07', detachmentId: 'det-1', exitedAt: '2026-07-20', exitReason: 'resigned',
    })
  })

  it('drops a milestone that would fall after the exit', () => {
    // Same 5-yr anniversary (2026-07-04), but guard exited BEFORE it.
    const ep = episode({ employee_id: 'b', start_date: '2021-07-04', end_date: '2026-07-01' })
    expect(reconstructExitedMilestones([ep], MONTHS)).toHaveLength(0)
  })

  it('drops a non-milestone year (e.g. 3 years)', () => {
    // 3-yr anniversary in 2026-07 is not in MILESTONE_YEARS (1/5/10/15/20/25/30).
    const ep = episode({ employee_id: 'c', start_date: '2023-07-04', end_date: '2026-08-01' })
    expect(reconstructExitedMilestones([ep], MONTHS)).toHaveLength(0)
  })

  it('clamps a Feb-29 start to Feb-28 in a non-leap anniversary year, year count still correct', () => {
    // 2016 was a leap year -> 10-yr anniversary lands in 2026-02 (not a leap year).
    const monthsThruFeb2026 = trailing12Months('2026-02-21')
    const ep = episode({ employee_id: 'd', start_date: '2016-02-29', end_date: '2026-03-15' })
    const rows = reconstructExitedMilestones([ep], monthsThruFeb2026)
    expect(rows).toHaveLength(1)
    expect(rows[0].milestoneYears).toBe(10)
    expect(rows[0].anniversaryDate).toBe('2026-02-28')
  })

  it('drops the Feb-29 milestone if the exit came before the clamped anniversary', () => {
    const monthsThruFeb2026 = trailing12Months('2026-02-21')
    const ep = episode({ employee_id: 'e', start_date: '2016-02-29', end_date: '2026-02-20' })
    expect(reconstructExitedMilestones([ep], monthsThruFeb2026)).toHaveLength(0)
  })

  it('yields nothing for a null start_date', () => {
    const ep = episode({ employee_id: 'f', start_date: null, end_date: '2026-07-20' })
    expect(reconstructExitedMilestones([ep], MONTHS)).toHaveLength(0)
  })

  it('yields nothing for a null end_date', () => {
    const ep = episode({ employee_id: 'g', start_date: '2021-07-04', end_date: null })
    expect(reconstructExitedMilestones([ep], MONTHS)).toHaveLength(0)
  })

  it('yields nothing for a null exit_reason', () => {
    const ep = episode({ employee_id: 'h', start_date: '2021-07-04', end_date: '2026-07-20', exit_reason: null })
    expect(reconstructExitedMilestones([ep], MONTHS)).toHaveLength(0)
  })

  it('drops an episode whose anniversary falls entirely outside the given window', () => {
    // 1-yr anniversary lands 2024-07-04 — well before the MONTHS window (2025-08..2026-07).
    const ep = episode({ employee_id: 'i', start_date: '2023-07-04', end_date: '2024-08-01' })
    expect(reconstructExitedMilestones([ep], MONTHS)).toHaveLength(0)
  })

  it('sorts milestoneYears desc, then anniversaryDate asc', () => {
    const eps: TerminalEpisode[] = [
      episode({ employee_id: 'j1', start_date: '2021-07-10', end_date: '2026-07-20' }), // 5y, 2026-07-10
      episode({ employee_id: 'j2', start_date: '2016-07-05', end_date: '2026-07-20' }), // 10y, 2026-07-05
      episode({ employee_id: 'j3', start_date: '2021-07-02', end_date: '2026-07-20' }), // 5y, 2026-07-02
    ]
    const rows = reconstructExitedMilestones(eps, MONTHS)
    expect(rows.map(r => r.employeeId)).toEqual(['j2', 'j3', 'j1'])
  })
})

describe('exitedContextLookup', () => {
  it('marks an anniversary that fell inside the closed episode', () => {
    const lookup = exitedContextLookup([
      episode({ employee_id: 'a', start_date: '2021-07-04', end_date: '2026-07-20' }),
    ])
    expect(lookup('a', '2026-07-04')).toEqual({ date: '2026-07-20', reason: 'resigned' })
  })

  it('includes the episode boundaries themselves', () => {
    const lookup = exitedContextLookup([
      episode({ employee_id: 'a', start_date: '2021-07-04', end_date: '2026-07-20' }),
    ])
    expect(lookup('a', '2021-07-04')).not.toBeNull()
    expect(lookup('a', '2026-07-20')).not.toBeNull()
  })

  it('does NOT mark an anniversary after the exit', () => {
    const lookup = exitedContextLookup([
      episode({ employee_id: 'a', start_date: '2021-07-04', end_date: '2026-07-20' }),
    ])
    expect(lookup('a', '2026-07-21')).toBeNull()
  })

  it('does NOT mark a reapplied guard\'s CURRENT-stint milestone', () => {
    // Left in 2024 after an earlier stint; back on the roster since 2025. The
    // 1-yr anniversary of the NEW stint must not be labelled exited.
    const lookup = exitedContextLookup([
      episode({ employee_id: 'r', start_date: '2019-01-10', end_date: '2024-03-01' }),
    ])
    expect(lookup('r', '2026-06-15')).toBeNull()
    // ...but the old stint's own 5-yr milestone still is.
    expect(lookup('r', '2024-01-10')).toEqual({ date: '2024-03-01', reason: 'resigned' })
  })

  it('returns null for an employee with no terminal episode', () => {
    const lookup = exitedContextLookup([
      episode({ employee_id: 'a', start_date: '2021-07-04', end_date: '2026-07-20' }),
    ])
    expect(lookup('someone-else', '2026-07-04')).toBeNull()
  })

  it('skips episodes missing a date or reason', () => {
    const lookup = exitedContextLookup([
      episode({ employee_id: 'a', start_date: null, end_date: '2026-07-20' }),
      episode({ employee_id: 'b', start_date: '2021-07-04', end_date: null }),
      episode({ employee_id: 'c', start_date: '2021-07-04', end_date: '2026-07-20', exit_reason: null }),
    ])
    expect(lookup('a', '2026-07-04')).toBeNull()
    expect(lookup('b', '2026-07-04')).toBeNull()
    expect(lookup('c', '2026-07-04')).toBeNull()
  })

  it('resolves overlapping episodes to the earliest end_date', () => {
    const lookup = exitedContextLookup([
      episode({ employee_id: 'o', start_date: '2020-01-01', end_date: '2026-05-27', exit_reason: 'resigned' }),
      episode({ employee_id: 'o', start_date: '2020-01-01', end_date: '2026-07-20', exit_reason: 'dismissed' }),
    ])
    expect(lookup('o', '2026-03-01')).toEqual({ date: '2026-05-27', reason: 'resigned' })
  })
})

describe('reconstructExitedMilestones — duplicate episodes', () => {
  it('emits one row when two overlapping episodes share a start date', () => {
    // Seen live: the same stint closed twice, a day apart. Both reproduce the
    // same 1-yr anniversary, which double-rendered the guard on the worklist.
    const eps: TerminalEpisode[] = [
      episode({ employee_id: 'd', start_date: '2025-05-08', end_date: '2026-05-30' }),
      episode({ employee_id: 'd', start_date: '2025-05-08', end_date: '2026-05-29' }),
    ]
    const rows = reconstructExitedMilestones(eps, MONTHS)
    expect(rows).toHaveLength(1)
    // Earliest end_date wins — same tie-break exitedContextLookup uses, so the
    // Exited chip shows the same date before and after the row is actioned.
    expect(rows[0].exitedAt).toBe('2026-05-29')
  })

  it('still emits both when the anniversaries differ', () => {
    const eps: TerminalEpisode[] = [
      episode({ employee_id: 'e1', start_date: '2025-05-08', end_date: '2026-05-30' }),
      episode({ employee_id: 'e2', start_date: '2025-05-09', end_date: '2026-05-30' }),
    ]
    expect(reconstructExitedMilestones(eps, MONTHS)).toHaveLength(2)
  })
})

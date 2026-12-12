import { describe, it, expect } from 'vitest'
import {
  decideUndo, decideRewind, rewindTargets, formatUndoWindowLeft,
  UNDO_WINDOW_MS, type UndoInput,
} from '@/lib/website-leads/undo'
import type { StatusHistoryEntry } from '@/lib/website-leads/types'

const ME = 'admin-1'
const SOMEONE_ELSE = 'admin-2'
const NOW = Date.parse('2026-08-14T03:20:00.000Z')

function entry(over: Partial<StatusHistoryEntry> = {}): StatusHistoryEntry {
  return {
    actor: ME,
    from: 'new',
    to: 'screening',
    reason: null,
    at: new Date(NOW - 60_000).toISOString(),
    ...over,
  }
}

function input(over: Partial<UndoInput> = {}): UndoInput {
  return {
    table: 'website_applications',
    status: 'screening',
    history: [entry()],
    converted: false,
    viewerId: ME,
    canOverride: false,
    nowMs: NOW,
    ...over,
  }
}

describe('the happy path', () => {
  it('takes back the misclick that started this — screening → new', () => {
    const d = decideUndo(input())
    expect(d).toEqual({
      ok: true, to: 'new', from: 'screening',
      applicantWasNotified: false, msLeft: UNDO_WINDOW_MS - 60_000,
    })
  })

  it('works the same on the inquiry funnel', () => {
    const d = decideUndo(input({
      table: 'website_inquiries',
      status: 'contacted',
      history: [entry({ to: 'contacted' })],
    }))
    expect(d.ok && d.to).toBe('new')
  })

  it('takes back the LAST change only, not the whole trail', () => {
    const d = decideUndo(input({
      status: 'interview',
      history: [entry(), entry({ from: 'screening', to: 'interview' })],
    }))
    expect(d.ok && d.to).toBe('screening')
  })
})

describe('what it refuses', () => {
  it('refuses when nothing has happened yet', () => {
    const d = decideUndo(input({ history: [] }))
    expect(d.ok).toBe(false)
  })

  it('refuses to undo a rewind, and says so distinctly', () => {
    const d = decideUndo(input({
      status: 'new',
      history: [entry(), entry({ from: 'screening', to: 'new', rewind: true })],
    }))
    expect(d).toEqual({ ok: false, reason: 'The last change was a rewind.' })
  })

  it('refuses to undo an undo — no infinite toggle', () => {
    const d = decideUndo(input({
      status: 'new',
      history: [entry(), entry({ from: 'screening', to: 'new', undo: true })],
    }))
    expect(d).toEqual({ ok: false, reason: 'The last change was already an undo.' })
  })

  it('refuses when the row moved underneath the history', () => {
    const d = decideUndo(input({ status: 'interview' }))
    expect(d.ok).toBe(false)
  })

  it('refuses once a real employee/detachment exists off the lead', () => {
    const d = decideUndo(input({ converted: true }))
    expect(d.ok).toBe(false)
    expect(!d.ok && d.reason).toMatch(/onboarded as an employee/)
  })

  it('refuses past the 24h window, allows right at the edge', () => {
    const stale = { at: new Date(NOW - UNDO_WINDOW_MS - 1).toISOString() }
    expect(decideUndo(input({ history: [entry(stale)] })).ok).toBe(false)

    const edge = { at: new Date(NOW - UNDO_WINDOW_MS).toISOString() }
    expect(decideUndo(input({ history: [entry(edge)] })).ok).toBe(true)
  })

  it('refuses another admin an undo of a change they did not make', () => {
    const d = decideUndo(input({ history: [entry({ actor: SOMEONE_ELSE })] }))
    expect(d).toEqual({ ok: false, reason: 'Only the admin who made the change can take it back.' })
  })

  it('refuses an anonymous viewer even on a null-actor entry', () => {
    const d = decideUndo(input({ viewerId: null, history: [entry({ actor: null })] }))
    expect(d.ok).toBe(false)
  })

  it('refuses a previous status the pipeline does not have', () => {
    const d = decideUndo(input({ history: [entry({ from: 'shortlisted' })] }))
    expect(d.ok).toBe(false)
  })

  it('refuses an unparseable timestamp rather than treating it as fresh', () => {
    const d = decideUndo(input({ history: [entry({ at: 'not a date' })] }))
    expect(d.ok).toBe(false)
  })
})

describe('the override tier', () => {
  it('lets a Super Admin / Dept Manager take back someone else’s change', () => {
    const d = decideUndo(input({ history: [entry({ actor: SOMEONE_ELSE })], canOverride: true }))
    expect(d.ok && d.to).toBe('new')
  })

  it('does not let override bypass the window or a conversion', () => {
    const stale = entry({ actor: SOMEONE_ELSE, at: new Date(NOW - UNDO_WINDOW_MS - 1).toISOString() })
    expect(decideUndo(input({ history: [stale], canOverride: true })).ok).toBe(false)
    expect(decideUndo(input({ canOverride: true, converted: true })).ok).toBe(false)
  })
})

describe('the already-notified warning', () => {
  it('flags milestone statuses the applicant was told about', () => {
    for (const to of ['interview', 'hired', 'rejected']) {
      const d = decideUndo(input({ status: to, history: [entry({ from: 'screening', to })] }))
      expect(d.ok && d.applicantWasNotified).toBe(true)
    }
  })

  it('does not flag screening — no applicant comms fire on it', () => {
    const d = decideUndo(input())
    expect(d.ok && d.applicantWasNotified).toBe(false)
  })

  it('never flags inquiries — there is no applicant to notify', () => {
    const d = decideUndo(input({
      table: 'website_inquiries',
      status: 'won',
      history: [entry({ from: 'quoted', to: 'won' })],
    }))
    expect(d.ok && d.applicantWasNotified).toBe(false)
  })
})

describe('the countdown', () => {
  it('reports the window left, shrinking as the clock runs', () => {
    const d = decideUndo(input())
    expect(d.ok && d.msLeft).toBe(UNDO_WINDOW_MS - 60_000)
  })

  it('never reports negative time', () => {
    const d = decideUndo(input({
      history: [entry({ at: new Date(NOW - UNDO_WINDOW_MS).toISOString() })],
    }))
    expect(d.ok && d.msLeft).toBe(0)
  })

  it('formats coarsely — no ticking seconds a snapshot could not honour', () => {
    expect(formatUndoWindowLeft(0)).toBe('expired')
    expect(formatUndoWindowLeft(-5)).toBe('expired')
    expect(formatUndoWindowLeft(30_000)).toBe('under a minute left')
    expect(formatUndoWindowLeft(45 * 60_000)).toBe('45m left')
    expect(formatUndoWindowLeft(3 * 3_600_000 + 20 * 60_000)).toBe('3h 20m left')
    expect(formatUndoWindowLeft(23 * 3_600_000)).toBe('23h left')
    expect(formatUndoWindowLeft(UNDO_WINDOW_MS)).toBe('24h left')
  })
})

describe('rewind targets', () => {
  it('offers every earlier status the lead has actually held, nearest first', () => {
    const history = [
      entry({ from: 'new', to: 'screening' }),
      entry({ from: 'screening', to: 'interview' }),
    ]
    expect(rewindTargets('website_applications', 'interview', history)).toEqual(['screening', 'new'])
  })

  it('never offers a FORWARD jump dressed as a rewind', () => {
    // Already undone once: the lead has held `screening`, but it is ahead of
    // `new`, so it must not appear as somewhere to rewind TO.
    const history = [
      entry({ from: 'new', to: 'screening' }),
      entry({ from: 'screening', to: 'new', undo: true }),
    ]
    expect(rewindTargets('website_applications', 'new', history)).toEqual([])
  })

  it('offers the whole earlier chain from a terminal status', () => {
    const history = [
      entry({ from: 'new', to: 'screening' }),
      entry({ from: 'screening', to: 'rejected' }),
    ]
    expect(rewindTargets('website_applications', 'rejected', history)).toEqual(['screening', 'new'])
  })

  it('offers nothing at the head of the pipeline', () => {
    expect(rewindTargets('website_applications', 'new', [])).toEqual([])
  })

  it('works the inquiry funnel too', () => {
    const history = [
      entry({ from: 'new', to: 'contacted' }),
      entry({ from: 'contacted', to: 'qualified' }),
    ]
    expect(rewindTargets('website_inquiries', 'qualified', history)).toEqual(['contacted', 'new'])
  })

  it('ignores statuses that are not in the taxonomy at all', () => {
    const history = [entry({ from: 'shortlisted', to: 'screening' })]
    expect(rewindTargets('website_applications', 'screening', history)).toEqual([])
  })
})

describe('rewind decision', () => {
  const history = [
    entry({ from: 'new', to: 'screening' }),
    entry({ from: 'screening', to: 'interview' }),
  ]
  const base = {
    table: 'website_applications' as const,
    status: 'interview',
    to: 'new',
    history,
    converted: false,
    canManage: true,
  }

  it('lets the manage tier step back more than one status', () => {
    expect(decideRewind(base)).toEqual({ ok: true, to: 'new', applicantWasNotified: true })
  })

  it('refuses anyone below the manage tier', () => {
    const d = decideRewind({ ...base, canManage: false })
    expect(d).toEqual({
      ok: false,
      reason: 'Only a Super Admin or Department Manager can rewind a lead.',
    })
  })

  it('refuses once the lead has been converted', () => {
    expect(decideRewind({ ...base, converted: true }).ok).toBe(false)
  })

  it('refuses a status the lead has never held', () => {
    const d = decideRewind({ ...base, history: [entry({ from: 'new', to: 'screening' })], status: 'screening', to: 'interview' })
    expect(d.ok).toBe(false)
  })

  it('refuses a no-op', () => {
    expect(decideRewind({ ...base, to: 'interview' })).toEqual({
      ok: false, reason: 'That is the status it is already in.',
    })
  })

  it('has no time limit — unlike undo', () => {
    const ancient = [
      entry({ from: 'new', to: 'screening', at: '2020-01-01T00:00:00.000Z' }),
      entry({ from: 'screening', to: 'interview', at: '2020-01-02T00:00:00.000Z' }),
    ]
    expect(decideRewind({ ...base, history: ancient }).ok).toBe(true)
  })

  it('flags the applicant-notified warning off the status being left', () => {
    const inq = decideRewind({
      table: 'website_inquiries', status: 'won', to: 'new', converted: false, canManage: true,
      history: [entry({ from: 'new', to: 'quoted' }), entry({ from: 'quoted', to: 'won' })],
    })
    expect(inq.ok && inq.applicantWasNotified).toBe(false)
  })
})

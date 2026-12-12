// lib/sa-payroll/unsubmitted-nudge.test.ts
//
// Two things here are correctness, not cosmetics:
//   - `periodDedupKey` must be order-independent, or the manual Nudge button and
//     the weekly digest would fail to recognise each other's sends and an SA
//     could get two reminders in one day;
//   - the email must deep-link to the RIGHT period, since the whole point of the
//     message is to get the SA into that period's grid.

import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  periodDedupKey,
  nudgeEmailChannelOpen,
  unsubmittedNudgeCopy,
  unsubmittedNudgeEmail,
  type NudgePeriod,
} from './unsubmitted-nudge'

const P = (id: string, code: string, overdue = false): NudgePeriod => ({
  periodId: id,
  periodCode: code,
  startDate: '2026-07-16',
  endDate: '2026-07-31',
  deadline: '2026-08-03',
  overdue,
})

describe('periodDedupKey', () => {
  it('is order-independent', () => {
    expect(periodDedupKey([P('b', '2'), P('a', '1')])).toBe(periodDedupKey([P('a', '1'), P('b', '2')]))
  })
})

describe('nudgeEmailChannelOpen', () => {
  const prev = process.env.EMAIL_NOTIFICATIONS_ENABLED
  afterEach(() => {
    if (prev === undefined) delete process.env.EMAIL_NOTIFICATIONS_ENABLED
    else process.env.EMAIL_NOTIFICATIONS_ENABLED = prev
  })

  it('sends no email when the registry row omits the email channel', () => {
    // The live state for this kind since 2026-08-17 — the owner asked for in-app
    // only, because the first weekly run faced 49 overdue SA-periods and would
    // have emailed nearly every Security Assistant at once.
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
    expect(nudgeEmailChannelOpen(['in_app'])).toBe(false)
  })

  it('opens when the channel is listed and the env flag is on', () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
    expect(nudgeEmailChannelOpen(['in_app', 'email'])).toBe(true)
  })

  it('respects the global env kill-switch even with the channel on', () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'false'
    expect(nudgeEmailChannelOpen(['in_app', 'email'])).toBe(false)
  })

})

describe('unsubmittedNudgeCopy', () => {
  it('names the single period in the title', () => {
    const { title, body } = unsubmittedNudgeCopy([P('a', '1426')])
    expect(title).toContain('1426')
    expect(body).toContain('1426')
  })

  it('flags an overdue single period with its deadline', () => {
    const { title, body } = unsubmittedNudgeCopy([P('a', '1426', true)])
    expect(title).toContain('overdue')
    expect(body).toContain('Aug 3, 2026')
  })

  it('does not mention a deadline for a period that is not yet late', () => {
    const { body } = unsubmittedNudgeCopy([P('a', '1426', false)])
    expect(body).not.toContain('submission date was')
  })

  it('switches to a counted list for several periods, and counts the overdue ones', () => {
    const { title, body } = unsubmittedNudgeCopy([P('a', '1426', true), P('b', '1326', false)])
    expect(title).toContain('2 payroll DMCs')
    expect(title).toContain('1 overdue')
    expect(body).toContain('1426')
    expect(body).toContain('1326')
  })
})

describe('unsubmittedNudgeEmail', () => {
  it('deep-links each period by id', () => {
    const { html } = unsubmittedNudgeEmail('Puleya, Pugufo E.', [P('per-1', '1426')], 'https://example.test')
    expect(html).toContain('https://example.test/dashboard/reports/securityassistant/payroll?period=per-1')
    expect(html).toContain('Puleya, Pugufo E.')
  })

  it('strips the leading emoji from the subject line', () => {
    const { subject } = unsubmittedNudgeEmail('X', [P('a', '1426', true)], 'https://example.test')
    expect(subject.startsWith('[Eagle Watch] Payroll')).toBe(true)
  })
})

describe('open-duty annotation', () => {
  it('tells a single-period SA to fix incomplete duties first', () => {
    const { body } = unsubmittedNudgeCopy([{ ...P('a', '1426'), openDuties: 2 }])
    expect(body).toContain('2 incomplete duties need both a Start and an End sound-off')
  })

  it('annotates only the blocked periods in a multi-period list', () => {
    const { body } = unsubmittedNudgeCopy([
      { ...P('a', '1426'), openDuties: 1 },
      P('b', '1326'),
    ])
    expect(body).toContain('fix 1 incomplete duty first')
    // The clean period's line carries no fix note.
    const cleanLine = body.split('\n').find((l) => l.includes('1326'))!
    expect(cleanLine).not.toContain('incomplete')
  })

  it('says nothing extra when openDuties is 0 or absent', () => {
    const { body } = unsubmittedNudgeCopy([{ ...P('a', '1426'), openDuties: 0 }, P('b', '1326')])
    expect(body).not.toContain('incomplete')
  })

  it('carries the fix note into the email items', () => {
    const { html } = unsubmittedNudgeEmail('X', [{ ...P('per-1', '1426'), openDuties: 3 }], 'https://example.test')
    expect(html).toContain('fix 3 incomplete duties first')
  })
})

// ── What the in-app card row stores ──────────────────────────────────────────
// The card has no other source for its copy: a payload without `body` rendered
// as a blank card for 70 SA rows. These drive the REAL sendUnsubmittedNudge
// against a fake client and read back the inserted row.
describe('sendUnsubmittedNudge — stored payload', () => {
  async function run(periods: NudgePeriod[]) {
    vi.resetModules()
    vi.doMock('@/lib/notifications/registry', () => ({
      getNotificationMeta: async () => ({ enabled: true, channels: ['in_app'] }),
    }))
    vi.doMock('@/lib/notifications/dispatch', () => ({
      resolveDispatch: async () => ({ mode: 'legacy' }),
    }))
    vi.doMock('@/lib/notifications/email', () => ({ sendEmail: async () => ({ ok: true }) }))
    const { sendUnsubmittedNudge } = await import('./unsubmitted-nudge')
    const inserted: Array<Record<string, any>> = []
    const sb = {
      from: (table: string) => table === 'notifications'
        ? { insert: async (row: Record<string, any>) => { inserted.push(row); return { error: null } } }
        : { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) },
    }
    const res = await sendUnsubmittedNudge(sb, {
      saId: 'sa-1', saName: 'SA One', saEmail: null, userIds: ['u1'], periods, alreadyNudged: new Set(),
    })
    return { res, row: inserted[0] }
  }

  afterEach(() => { vi.doUnmock('@/lib/notifications/registry'); vi.doUnmock('@/lib/notifications/dispatch'); vi.doUnmock('@/lib/notifications/email') })

  it('stores a COMPACT single-line card body next to the title (not the email digest)', async () => {
    const periods = [P('per-1', '1426', true), P('per-2', '1526')]
    const { res, row } = await run(periods)
    expect(res.notified).toBe(1)
    expect(row.payload.title).toBe(unsubmittedNudgeCopy(periods).title)
    expect(row.payload.body).toBe('Unsubmitted: 1426, 1526')
    expect(row.payload.body).not.toContain('\n')
  })

  it('compact body caps at 6 codes and appends the capped open-duty note', async () => {
    const periods = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id, i) => ({ ...P(id, `c${i + 1}`), openDuties: i < 2 ? 2 : 0 }))
    const { row } = await run(periods)
    expect(row.payload.body).toBe('Unsubmitted: c1, c2, c3, c4, c5, c6 +2 more. Fix incomplete duties first: c1 (2), c2 (2)')
  })

  it('the email digest copy is unchanged (still the long multi-line form)', () => {
    expect(unsubmittedNudgeCopy([P('a', '1'), P('b', '2')]).body).toContain('You have 2 Weekly Accomplishment DMCs still unsubmitted:\n')
  })

  it('keeps the legacy keys the dedup + href rely on', async () => {
    const { row } = await run([P('per-1', '1426', true), P('per-2', '1526')])
    expect(row.payload.period_ids).toEqual(['per-1', 'per-2'])
    expect(row.payload.period_codes).toEqual(['1426', '1526'])
    expect(row.payload.overdue_count).toBe(1)
  })

  it('stores open_duties only for periods with a positive count', async () => {
    const { row } = await run([
      { ...P('per-1', '1426'), openDuties: 2 },
      { ...P('per-2', '1526'), openDuties: 0 },
      P('per-3', '1626'),
    ])
    expect(row.payload.open_duties).toEqual({ 'per-1': 2 })
  })

  it('omits open_duties entirely when no period is blocked', async () => {
    const { row } = await run([P('per-1', '1426'), { ...P('per-2', '1526'), openDuties: 0 }])
    expect('open_duties' in row.payload).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import { createRowGenerations, liveInboxRowDecision, verifyLiveInboxRow } from '../inbox-live'

describe('liveInboxRowDecision', () => {
  it('hides a live row whose kind the admin switched off', () => expect(liveInboxRowDecision({ type: 'sa_payroll.period_digest' }, ['sa_payroll.period_digest'])).toBe('hide'))
  it('shows other kinds', () => expect(liveInboxRowDecision({ type: 'dar.deadline_missed' }, ['sa_payroll.period_digest'])).toBe('show'))
  it('shows everything when the read succeeded and nothing is switched off', () => expect(liveInboxRowDecision({ type: 'x' }, [])).toBe('show'))
  it('UNKNOWN switches (null) never show blindly: verify against the filtered list', () => expect(liveInboxRowDecision({ type: 'sa_payroll.period_digest' }, null)).toBe('verify'))
})

describe('createRowGenerations (a verification is only valid while it is the newest event for its row)', () => {
  it('a generation is current until a newer event for the SAME row bumps it', () => {
    const g = createRowGenerations()
    const first = g.bump('r1')
    expect(g.isCurrent('r1', first)).toBe(true)
    const second = g.bump('r1')
    expect(second).not.toBe(first)
    expect(g.isCurrent('r1', first)).toBe(false)
    expect(g.isCurrent('r1', second)).toBe(true)
  })
  it('events for other rows do not invalidate it, and an unknown row is never current', () => {
    const g = createRowGenerations()
    const a = g.bump('r1')
    g.bump('r2')
    expect(g.isCurrent('r1', a)).toBe(true)
    expect(g.isCurrent('never-seen', a)).toBe(false)
  })
})

describe('verifyLiveInboxRow (the unknown-switches fallback)', () => {
  it('admits the row only when the filtered list contains its id', async () => {
    expect(await verifyLiveInboxRow('r1', async () => [{ id: 'r1' }, { id: 'r2' }])).toBe(true)
    expect(await verifyLiveInboxRow('r1', async () => [{ id: 'r2' }])).toBe(false)
  })
  it('an empty list (the row is not unread any more) does not admit the row', async () => {
    expect(await verifyLiveInboxRow('r1', async () => [])).toBe(false)
  })
  it('null (getInboxItems could not read the list) admits nothing', async () => {
    expect(await verifyLiveInboxRow('r1', async () => null)).toBe(false)
  })
  it('a rejected refetch does not admit the row and does not throw', async () => {
    await expect(verifyLiveInboxRow('r1', async () => { throw new Error('boom') })).resolves.toBe(false)
  })
})

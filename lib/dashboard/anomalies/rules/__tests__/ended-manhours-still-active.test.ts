import { beforeEach, describe, expect, it, vi } from 'vitest'

// Synthetic stores only. The two readers are mocked: the rule's job is mapping them to items.
const mocks = vi.hoisted(() => ({
  loadEndedStores: vi.fn(),
  readAutoCloseEnabled: vi.fn(),
  createAdminClient: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/lib/detachments/auto-close-settings', () => ({ readAutoCloseEnabled: mocks.readAutoCloseEnabled }))
vi.mock('@/lib/detachments/auto-close', async (orig) => ({
  ...(await orig<typeof import('@/lib/detachments/auto-close')>()),
  loadEndedStores: mocks.loadEndedStores,
}))

import { endedManhoursStillActiveRule, closeReadyText } from '../ended-manhours-still-active'
import { ANOMALY_RULES } from '../../registry'

const TODAY = '2026-11-10'
const DETAIL = { postedGuardCount: 0, onLoanCount: 0, onLoanLegacyCount: 0, disputedCount: 0, incomingCount: 0, startDate: null, statusChangedOn: null }

function held(id: string, reason: string, detail: Partial<typeof DETAIL> = {}) {
  return { id, name: `Store ${id}`, lastEnd: '2026-10-25', reason, detail: { ...DETAIL, ...detail } }
}
const ready = (id: string) => ({ id, name: `Store ${id}`, lastEnd: '2026-10-25', status: 'operational' })

// The rule probes the same prerequisites the nightly runner does (R13-S1): body marker >= 2 and the writer guard.
// `sb` is the service-role client the rule builds; its rpc answers are what each variant changes.
type RpcAnswer = { data?: unknown; error?: unknown } | Error
let marker: RpcAnswer
let probe: RpcAnswer
const rpc = vi.fn(async (name: string) => {
  const a = name === 'detachment_auto_close_body_version' ? marker : probe
  if (a instanceof Error) throw a
  return { data: a.data ?? null, error: a.error ?? null }
})
// The guard probe is the read-only gate twin (#1893): it answers a bare boolean and never calls the mutating close RPC.
const GUARD_PRESENT: RpcAnswer = { data: true }
const GUARD_MISSING: RpcAnswer = { data: false }

const run = () => endedManhoursStillActiveRule.compute({ supabase: {} as never, today: TODAY })

beforeEach(() => {
  vi.clearAllMocks()
  marker = { data: 3 }
  probe = GUARD_PRESENT
  mocks.createAdminClient.mockReturnValue({ admin: true, rpc })
  mocks.readAutoCloseEnabled.mockResolvedValue({ ok: true, enabled: true })
})

describe('endedManhoursStillActiveRule', () => {
  it('lists held stores with their plain-English reason and links to the store profile', async () => {
    mocks.loadEndedStores.mockResolvedValue({ close: [], held: [held('a', 'guards_posted', { postedGuardCount: 3 })] })
    const r = await run()
    expect(r.items).toEqual([
      {
        id: 'a', name: 'Store a', href: '/dashboard/admin/clients/detachments/a',
        subText: 'Manhours ended Oct 25, 2026 · 3 guards still posted', severity: 'danger',
      },
    ])
    expect(r.label).toBe('Active store, authorized manhours ended')
    expect(r.classification).toBe('operations')
    expect(r.count).toBe(1)
    expect(mocks.loadEndedStores).toHaveBeenCalledWith(expect.objectContaining({ admin: true }), TODAY)
  })

  it('rates guards_posted, guard_on_loan, movement_disputed and incoming high, every other hold a warning', async () => {
    const reasons = ['grace', 'keep_open_requested', 'main_office', 'live_subs', 'guards_posted', 'guard_on_loan', 'movement_disputed', 'incoming', 'reactivated_after', 'created_after', 'starts_after']
    mocks.loadEndedStores.mockResolvedValue({ close: [], held: reasons.map((x) => held(x, x, { incomingCount: 1, postedGuardCount: 1, onLoanCount: 1, disputedCount: 1 })) })
    const r = await run()
    const sev = Object.fromEntries(r.items.map((i) => [i.id, i.severity]))
    expect(sev).toEqual({
      grace: 'warn', keep_open_requested: 'warn', main_office: 'warn', live_subs: 'warn', guards_posted: 'danger', guard_on_loan: 'danger', movement_disputed: 'danger', incoming: 'danger',
      reactivated_after: 'warn', created_after: 'warn', starts_after: 'warn',
    })
    expect(r.severity).toBe('danger')
    // high items first
    expect(r.items.slice(0, 4).map((i) => i.id).sort()).toEqual(['guard_on_loan', 'guards_posted', 'incoming', 'movement_disputed'])
  })

  it('words a guard_on_loan hold for the card', async () => {
    mocks.loadEndedStores.mockResolvedValue({ close: [], held: [held('l', 'guard_on_loan', { onLoanCount: 1 })] })
    expect((await run()).items[0]).toMatchObject({ subText: 'Manhours ended Oct 25, 2026 · a guard on loan is due back', severity: 'danger' })
  })

  it('words a movement_disputed hold for the card', async () => {
    mocks.loadEndedStores.mockResolvedValue({ close: [], held: [held('d', 'movement_disputed', { disputedCount: 1 })] })
    expect((await run()).items[0]).toMatchObject({ subText: 'Manhours ended Oct 25, 2026 · a flagged movement could put a guard back here', severity: 'danger' })
  })

  it('is a warning overall when only low-severity items exist, ok when empty', async () => {
    mocks.loadEndedStores.mockResolvedValue({ close: [ready('r')], held: [held('g', 'grace')] })
    expect((await run()).severity).toBe('warn')
    mocks.loadEndedStores.mockResolvedValue({ close: [], held: [] })
    const empty = await run()
    expect(empty).toMatchObject({ count: 0, severity: 'ok', items: [] })
    expect(empty.unavailable).toBeUndefined()
  })

  it('says close-ready stores close automatically tonight when the switch is on', async () => {
    mocks.loadEndedStores.mockResolvedValue({ close: [ready('r')], held: [] })
    const r = await run()
    expect(r.items[0]).toMatchObject({ subText: 'Manhours ended Oct 25, 2026 · closes automatically tonight', severity: 'warn', href: '/dashboard/admin/clients/detachments/r' })
  })

  it('says automatic closing is switched off when the switch is off', async () => {
    mocks.readAutoCloseEnabled.mockResolvedValue({ ok: true, enabled: false })
    mocks.loadEndedStores.mockResolvedValue({ close: [ready('r')], held: [] })
    expect((await run()).items[0].subText).toBe('Manhours ended Oct 25, 2026 · automatic closing is switched off')
  })

  describe('close-ready wording follows what the nightly runner would do (R13-S1)', () => {
    const subText = async () => {
      mocks.loadEndedStores.mockResolvedValue({ close: [ready('r')], held: [] })
      const r = await run()
      expect(r.unavailable).toBeUndefined()
      return r.items[0].subText
    }
    const HEAD = 'Manhours ended Oct 25, 2026'

    it('all prerequisites good: closes automatically tonight', async () => {
      expect(await subText()).toBe(`${HEAD} · closes automatically tonight`)
      expect(rpc).toHaveBeenCalledWith('detachment_auto_close_body_version')
      expect(rpc).toHaveBeenCalledWith('detachment_auto_close_writer_guard_ready')
      // a page render never enters the mutating close RPC
      expect(rpc).not.toHaveBeenCalledWith('auto_close_ended_detachment', expect.anything())
    })

    it('kill switch off: switched off, whatever the database state', async () => {
      mocks.readAutoCloseEnabled.mockResolvedValue({ ok: true, enabled: false })
      marker = { data: 1 }
      expect(await subText()).toBe(`${HEAD} · automatic closing is switched off`)
    })

    it('body marker function missing: paused until the database update is installed, never "tonight"', async () => {
      marker = { error: { code: '42883', message: 'function does not exist' } }
      expect(await subText()).toBe(`${HEAD} · ready to close; automatic closing is paused until the database update is installed`)
    })

    it('body marker below 2: paused until the database update is installed', async () => {
      marker = { data: 1 }
      expect(await subText()).toBe(`${HEAD} · ready to close; automatic closing is paused until the database update is installed`)
    })

    it('writer guard missing (the read-only gate answers false): paused until the closed-store protection is installed', async () => {
      probe = GUARD_MISSING
      expect(await subText()).toBe(`${HEAD} · ready to close; automatic closing is paused until the closed-store protection for guard moves is installed`)
    })

    it('an unreadable check fails closed: plain "ready to close", not "tonight" (marker error, marker throws, probe error, probe odd answer)', async () => {
      for (const [m, p] of [
        [{ error: { code: '57014' } }, GUARD_PRESENT],
        [new Error('boom'), GUARD_PRESENT],
        [{ data: 3 }, { error: { code: '57014' } }],
        [{ data: 3 }, new Error('boom')],
        [{ data: 3 }, { data: [] }],
        [{ data: 3 }, { data: null }],
        [{ data: 3 }, { error: { code: '42883', message: 'function does not exist' } }],
      ] as [RpcAnswer, RpcAnswer][]) {
        marker = m
        probe = p
        expect(await subText()).toBe(`${HEAD} · ready to close`)
      }
    })

    it('does not probe when nothing is close-ready', async () => {
      mocks.loadEndedStores.mockResolvedValue({ close: [], held: [held('g', 'grace')] })
      await run()
      expect(rpc).not.toHaveBeenCalled()
    })

    it('probes once however many stores are close-ready', async () => {
      mocks.loadEndedStores.mockResolvedValue({ close: [ready('a'), ready('b')], held: [] })
      await run()
      expect(rpc).toHaveBeenCalledTimes(2) // one marker read + one guard probe
    })
  })

  it('says only "ready to close" when the switch could not be read (not unavailable)', async () => {
    mocks.readAutoCloseEnabled.mockResolvedValue({ ok: false, reason: 'unreadable' })
    mocks.loadEndedStores.mockResolvedValue({ close: [ready('r')], held: [] })
    const r = await run()
    expect(r.items[0].subText).toBe('Manhours ended Oct 25, 2026 · ready to close')
    expect(r.unavailable).toBeUndefined()
  })

  it('says only "ready to close" when the switch holds an unrecognised value', async () => {
    mocks.readAutoCloseEnabled.mockResolvedValue({ ok: false, reason: 'invalid' })
    mocks.loadEndedStores.mockResolvedValue({ close: [ready('r')], held: [] })
    const r = await run()
    expect(r.items[0].subText).toBe('Manhours ended Oct 25, 2026 · ready to close')
    expect(r.unavailable).toBeUndefined()
  })

  it('is unavailable (never throws) when the stores read fails', async () => {
    mocks.loadEndedStores.mockRejectedValue(new Error('Auto-close read failed'))
    const r = await run()
    expect(r).toMatchObject({ unavailable: true, count: 0, severity: 'ok', items: [] })
  })

  it('is unavailable when the service-role client cannot be created', async () => {
    mocks.createAdminClient.mockImplementation(() => { throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set') })
    expect((await run()).unavailable).toBe(true)
  })
})

describe('closeReadyText', () => {
  const READY = { ok: true } as const
  it('has the variants', () => {
    expect(closeReadyText('2026-10-25', { ok: true, enabled: true }, READY)).toMatch(/closes automatically tonight$/)
    expect(closeReadyText('2026-10-25', { ok: true, enabled: false }, READY)).toMatch(/automatic closing is switched off$/)
    expect(closeReadyText('2026-10-25', { ok: false, reason: 'unreadable' }, READY)).toMatch(/ready to close$/)
    expect(closeReadyText('2026-10-25', { ok: false, reason: 'invalid' }, READY)).toMatch(/ready to close$/)
    expect(closeReadyText('2026-10-25', { ok: true, enabled: true }, { ok: false, reason: 'not_upgraded' })).toMatch(/paused until the database update is installed$/)
    expect(closeReadyText('2026-10-25', { ok: true, enabled: true }, { ok: false, reason: 'writer_guard_missing' })).toMatch(/paused until the closed-store protection for guard moves is installed$/)
    expect(closeReadyText('2026-10-25', { ok: true, enabled: true }, { ok: false, reason: 'unverified' })).toMatch(/ready to close$/)
  })
})

describe('registration', () => {
  it('is in ANOMALY_RULES exactly once, with a unique key and the drill-page route', () => {
    const matches = ANOMALY_RULES.filter((r) => r.key === 'ended-manhours-still-active')
    expect(matches).toEqual([endedManhoursStillActiveRule])
    expect(new Set(ANOMALY_RULES.map((r) => r.key)).size).toBe(ANOMALY_RULES.length)
  })
})

// runSaPayrollPeriodDigest reads the period list and the roster through the STRICT twins and THROWS on a failed read, so
// withCronHealth records the run `failed` (red) instead of an `ok` skip. The cursor stays untouched, so the next daily run
// retries inside DIGEST_LOOKBACK_DAYS. Real readers against the in-memory double; only the notification and ledger edges are stubbed.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { memorySupabase, type InjectedFailure } from './helpers/memory-supabase'
import { twinRows } from './helpers/sa-windows'

const h = vi.hoisted(() => ({ notify: vi.fn(), ledgers: vi.fn(), upsert: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => h.notify(...a) }))
vi.mock('@/lib/notifications/digest-cadence', () => ({ digestCadenceGate: async () => ({ send: true }), releaseCadenceWhenNoEmail: async () => {} }))
vi.mock('@/lib/sa-payroll/settings', () => ({ getSaPayrollLedgerSettings: async () => ({}) }))
vi.mock('@/lib/sa-payroll/ledger-batch', () => ({ loadSaPayrollLedgersForPeriodChecked: (...a: unknown[]) => h.ledgers(...a) }))

import { runSaPayrollPeriodDigest, DIGEST_CURSOR_KEY, DIGEST_KIND } from '@/lib/sa-payroll/period-digest'

// 2026-08-17 noon PHT: the Aug 1-15 window ended two days ago, inside the 3-day catch-up window.
const NOW = new Date('2026-08-17T04:00:00Z')
const roster = [{ position: 'Security Assistant', employees: { id: 'sa-1', full_name: 'Ana Cruz', user_id: null, employee_type: 'sa', status: 'on_duty' } }]
const tables = () => ({
  payroll_periods: twinRows(4),
  detachment_supervisors: roster,
  app_settings: [],
  notification_registry: [{ source: 'admin', key: DIGEST_KIND, enabled: true }],
})

/** The memory double has no upsert: wrap it so the cursor write is observable. */
function client(fail: InjectedFailure[] = [], t: () => Parameters<typeof memorySupabase>[0] = tables) {
  const { client: base } = memorySupabase(t(), { fail })
  return {
    from(table: string) {
      const q = (base as unknown as { from: (t: string) => Record<string, unknown> }).from(table)
      return table === 'app_settings' ? { select: (...a: unknown[]) => (q.select as (...x: unknown[]) => unknown)(...a), upsert: h.upsert } : q
    },
  } as never
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.notify.mockReset(); h.notify.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
  h.ledgers.mockReset(); h.ledgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: [], settingsFallback: false })
  h.upsert.mockReset(); h.upsert.mockResolvedValue({ error: null })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('runSaPayrollPeriodDigest — a failed input read is a thrown failure, not a skip', () => {
  it('success path unchanged: notifies admins once and advances the cursor to the period end', async () => {
    const out = await runSaPayrollPeriodDigest(client())
    expect(out).toMatchObject({ fired: true, saCount: 1, skippedReason: null })
    expect(h.notify).toHaveBeenCalledTimes(1)
    // the cursor and the emailed marker reset travel in ONE upsert (#2235)
    expect(h.upsert).toHaveBeenCalledWith([{ key: DIGEST_CURSOR_KEY, value: '2026-08-15' }, { key: `${DIGEST_CURSOR_KEY}.emailed_occurrence`, value: '' }], { onConflict: 'key' })
  })

  it('payroll_periods read fails -> throws (not no_ended_period); nothing sent, cursor untouched', async () => {
    await expect(runSaPayrollPeriodDigest(client([{ table: 'payroll_periods' }]))).rejects.toThrow('SA periods read failed')
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('roster read fails -> throws (not empty_roster); nothing sent, cursor untouched', async () => {
    await expect(runSaPayrollPeriodDigest(client([{ table: 'detachment_supervisors' }]))).rejects.toThrow('SA roster read failed')
    expect(h.ledgers).not.toHaveBeenCalled()
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('cursor read fails -> throws (a blind re-fire could double-send); nothing sent, cursor untouched', async () => {
    await expect(runSaPayrollPeriodDigest(client([{ table: 'app_settings' }]))).rejects.toThrow('digest cursor read failed')
    expect(h.ledgers).not.toHaveBeenCalled()
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('notification_registry read fails -> throws (not registry_disabled); nothing sent, cursor untouched', async () => {
    await expect(runSaPayrollPeriodDigest(client([{ table: 'notification_registry' }]))).rejects.toThrow('notification registry read failed')
    expect(h.ledgers).not.toHaveBeenCalled()
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('cursor read LOST (status 0, no error) -> throws, not "never digested"; nothing sent, cursor untouched', async () => {
    await expect(runSaPayrollPeriodDigest(client([{ table: 'app_settings', lost: true }]))).rejects.toThrow('digest cursor read failed')
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('notification_registry read LOST (status 0, no error) -> throws, not registry_disabled; nothing sent, cursor untouched', async () => {
    await expect(runSaPayrollPeriodDigest(client([{ table: 'notification_registry', lost: true }]))).rejects.toThrow('notification registry read failed')
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('a ledger source read failed for an SA -> throws (the digest would say worked 0h); nothing sent, cursor untouched', async () => {
    h.ledgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: ['sa-1'], settingsFallback: false })
    await expect(runSaPayrollPeriodDigest(client())).rejects.toThrow('SA ledger read incomplete')
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('payroll settings fell back to defaults -> throws (the figures use the wrong thresholds); nothing sent, cursor untouched', async () => {
    h.ledgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: [], settingsFallback: true })
    await expect(runSaPayrollPeriodDigest(client())).rejects.toThrow('SA ledger read incomplete')
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('a successful registry row that is switched off is still the quiet registry_disabled skip', async () => {
    const { client: base } = memorySupabase({ ...tables(), notification_registry: [{ source: 'admin', key: DIGEST_KIND, enabled: false }] })
    const out = await runSaPayrollPeriodDigest(base)
    expect(out).toMatchObject({ fired: false, skippedReason: 'registry_disabled' })
  })

  it('a successful but empty roster is still the quiet empty_roster skip', async () => {
    const { client: base } = memorySupabase({ ...tables(), detachment_supervisors: [] })
    const out = await runSaPayrollPeriodDigest(base)
    expect(out).toMatchObject({ fired: false, skippedReason: 'empty_roster' })
  })
})

const waiting = (n: number) => () => ({
  ...tables(),
  sa_soundoff_corrections: Array.from({ length: n }, (_, i) => ({
    id: `c${i}`, sa_id: 'sa-1', soundoff_id: `s${i}`, kind: 'add_end', status: 'requested', requested_at: '2026-08-10T00:00:00.000Z', target_snapshot: null,
  })),
})
const sentBody = () => (h.notify.mock.calls[0][0] as { body: string }).body

describe('runSaPayrollPeriodDigest - waiting correction requests line', () => {
  it('puts "N correction requests waiting" in the sent digest (all waiting requests)', async () => {
    await runSaPayrollPeriodDigest(client([], waiting(2)))
    expect(sentBody()).toContain('2 correction requests waiting')
  })
  it('none waiting -> no line at all', async () => {
    await runSaPayrollPeriodDigest(client([], waiting(0)))
    expect(sentBody()).not.toMatch(/correction request/)
  })
  it('a FAILED waiting read drops the line (never "0 waiting"), still sends and advances the cursor, and logs only a constant message', async () => {
    const out = await runSaPayrollPeriodDigest(client([{ table: 'sa_soundoff_corrections' }], waiting(5)))
    expect(out).toMatchObject({ fired: true, skippedReason: null })
    expect(sentBody()).not.toMatch(/correction request/)
    // the cursor and the emailed marker reset travel in ONE upsert (#2235)
    expect(h.upsert).toHaveBeenCalledWith([{ key: DIGEST_CURSOR_KEY, value: '2026-08-15' }, { key: `${DIGEST_CURSOR_KEY}.emailed_occurrence`, value: '' }], { onConflict: 'key' })
    expect(console.error).toHaveBeenCalledWith('[sa-payroll] period digest: waiting-requests read failed')
  })
  it('a LOST waiting read (status 0, no error) is the same: line dropped, digest sent', async () => {
    await runSaPayrollPeriodDigest(client([{ table: 'sa_soundoff_corrections', lost: true }], waiting(5)))
    expect(sentBody()).not.toMatch(/correction request/)
    expect(h.notify).toHaveBeenCalledTimes(1)
  })
})

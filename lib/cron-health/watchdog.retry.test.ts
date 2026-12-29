import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// #2246(c): a fire/clear alert whose in-app copy failed is retried ONCE, in-app only, by the next pass of the same episode. Stateful multi-pass
// runs of the real watchdog and the real dedup rule; only the report reader, the notifier and the escalation planner are stubbed.
const h = vi.hoisted(() => ({ verdict: 'ok' as string, snoozed: false }))
vi.mock('server-only', () => ({}))
const CRON = {
  key: 'c1', label: 'C1', alertStateKey: 'c1.state', enabledKey: 'c1.enabled', channelsKey: 'c1.channels', audienceKey: 'c1.audience',
  snoozeUntilKey: 'c1.snooze', firstSeenAtKey: 'c1.first', lastAlertAtKey: 'c1.last_alert_at', lastFiredAtKey: 'c1.last_fired_at',
}
vi.mock('./read', () => ({ readCronHealth: async () => [{ cron: CRON, verdict: h.verdict, consecutiveFailures: 3, failStreak: 3, lastError: null, detail: 'x', scheduled: true }] }))
vi.mock('./registry', () => ({ MONITORED_CRONS: [] }))
vi.mock('./settings', () => ({ parseEscalationHours: () => 24, ESCALATION_HOURS_KEY: 'esc', isSnoozedUntil: () => h.snoozed }))
vi.mock('./escalation', () => ({ planEscalations: () => [], buildEscalationMessage: () => ({ title: 't', body: 'b' }) }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true }) }))

import { runCronHealthWatchdog } from './watchdog'

const MARKER = 'cron.health.alert_retry.c1'
let settings = fakeAppSettings()
const listQ = () => { const q: Record<string, unknown> = { then: (res: (v: unknown) => unknown) => res({ data: [], error: null }) }; for (const m of ['select', 'eq', 'is', 'lt', 'order', 'limit']) q[m] = () => q; return q }
const sb = { from: (t: string) => (t === 'app_settings' ? settings.table : listQ()) } as never
const pass = () => runCronHealthWatchdog(sb)
const marker = () => { const v = settings.get(MARKER); return v ? JSON.parse(v) : null }
const inAppMissing = { inAppExpected: true, inAppRowId: null, emailSent: false }
const inAppMissingEmailed = { inAppExpected: true, inAppRowId: null, emailSent: true }
const ok = { inAppExpected: true, inAppRowId: 'row-1', emailSent: true }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  settings = fakeAppSettings()
  h.verdict = 'failing'
  h.snoozed = false
  notifyAdmins.mockResolvedValue(ok)
})

describe('watchdog fire/clear: retry once, in-app only', () => {
  it('a delivered fire writes no marker', async () => {
    await pass()
    expect(settings.get(MARKER)).toBe('')
    expect(settings.get(CRON.alertStateKey)).toBe('failing')
  })

  it('in-app missing: the episode is consumed, a marker records the alert and the lastAlertAt it was written with', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissing)
    await pass()
    expect(settings.get(CRON.alertStateKey)).toBe('failing')
    expect(marker()).toMatchObject({ state: 'failing', priority: 'high', lastAlertAt: settings.get(CRON.lastAlertAtKey) })
    expect(marker().title).toContain('C1')
  })

  it('next pass of the same episode (email was accepted): ONE in-app-only resend, marker deleted; the third pass sends nothing', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissingEmailed)
    await pass()
    const out = await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
    expect(notifyAdmins.mock.calls[1][0]).toMatchObject({ type: 'cron.health_alert', restrictChannels: ['in_app'], priority: 'high' })
    expect(out).toMatchObject({ fired: 0, cleared: 0 })
    expect(settings.get(MARKER)).toBe('')
    await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
  })

  it('a thrown notify also leaves a marker', async () => {
    notifyAdmins.mockRejectedValueOnce(new Error('boom'))
    await pass()
    expect(marker()).toMatchObject({ state: 'failing' })
  })

  it('a failed RETRY is not retried again (once only)', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissing).mockResolvedValueOnce(inAppMissing)
    await pass(); await pass(); await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
    expect(settings.get(MARKER)).toBe('')
  })

  it('recovery on the next pass: the marker is dropped with the transition, the recovery notice goes out, no stale replay', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissing)
    await pass()
    h.verdict = 'ok'
    const out = await pass()
    expect(out).toMatchObject({ cleared: 1 })
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toBeUndefined()
    expect(settings.get(MARKER)).toBe('')
    await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
  })

  it('a failed CLEAR is retried once in-app; a renewed failure after it never replays the clear', async () => {
    await pass() // fire ok
    h.verdict = 'ok'
    notifyAdmins.mockResolvedValueOnce(inAppMissing)
    await pass() // clear fails -> marker state 'ok'
    expect(marker()).toMatchObject({ state: 'ok', priority: 'medium' })
    h.verdict = 'failing'
    await pass() // the episode moves on: a NEW fire; marker reset atomically with the transition
    expect(notifyAdmins).toHaveBeenCalledTimes(3)
    expect(notifyAdmins.mock.calls[2][0].title).toContain('keep failing')
    expect(settings.get(MARKER)).toBe('')
    await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(3)
  })

  it('a failed clear (email accepted) is retried in-app only while the job is still healthy', async () => {
    await pass()
    h.verdict = 'ok'
    notifyAdmins.mockResolvedValueOnce(inAppMissingEmailed)
    await pass()
    await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(3)
    expect(notifyAdmins.mock.calls[2][0]).toMatchObject({ restrictChannels: ['in_app'], title: expect.stringContaining('recovered') })
  })

  it('an email-only channel override never writes a marker', async () => {
    settings.store.set(CRON.channelsKey, 'email')
    notifyAdmins.mockResolvedValueOnce(inAppMissing)
    await pass()
    expect(settings.get(MARKER)).toBe('')
  })

  it('R1-B3: an override switched to email-only between passes means NO in-app retry', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissingEmailed)
    await pass()
    settings.store.set(CRON.channelsKey, 'email')
    await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(settings.get(MARKER)).toBe('')
  })

  it('R1-F1: nothing was emailed on the first attempt: the retry uses the job\'s CURRENT override, not in-app only', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissing) // emailSent: false
    await pass()
    expect(marker()).toMatchObject({ emailed: false })
    await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toBeUndefined()
  })

  it('R1-F1: nothing emailed and the override is now both channels incl. email: retry follows the override', async () => {
    settings.store.set(CRON.channelsKey, 'in_app,email')
    notifyAdmins.mockResolvedValueOnce(inAppMissing)
    await pass()
    await pass()
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toEqual(['in_app', 'email'])
  })

  it('R1-F1: a thrown notify (unknown) retries with the current override too', async () => {
    notifyAdmins.mockRejectedValueOnce(new Error('boom'))
    await pass()
    expect(marker()).toMatchObject({ emailed: false })
  })

  it('a muted job drops a leftover marker without resending', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissing)
    await pass()
    settings.store.set(CRON.enabledKey, 'false')
    await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(settings.get(MARKER)).toBe('')
  })

  it('a snoozed fire episode drops the marker without resending', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissing)
    await pass()
    h.snoozed = true
    await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(settings.get(MARKER)).toBe('')
  })

  it('a marker from another alert write (lastAlertAt differs) is dropped, not replayed', async () => {
    settings.store.set(CRON.alertStateKey, 'failing')
    settings.store.set(CRON.lastAlertAtKey, '2026-11-17T01:00:00.000Z')
    settings.store.set(MARKER, JSON.stringify({ state: 'failing', priority: 'high', title: 't', body: 'b', payload: {}, lastAlertAt: '2026-11-16T01:00:00.000Z' }))
    await pass()
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(settings.get(MARKER)).toBe('')
  })

  it('a snoozed FIRE transition leaves an existing marker alone (the episode is not consumed)', async () => {
    settings.store.set(CRON.alertStateKey, 'ok')
    settings.store.set(MARKER, 'keep-me')
    h.snoozed = true
    await pass()
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(settings.get(MARKER)).toBe('keep-me')
  })

  it('a state READ error does nothing for that cron: no alert, no retry, marker untouched', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissing)
    await pass()
    const before = settings.get(MARKER)
    settings.failRead = true
    await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(settings.get(MARKER)).toBe(before)
  })

  it('a failed marker delete is logged and the retry is skipped (never an endless hourly resend)', async () => {
    notifyAdmins.mockResolvedValueOnce(inAppMissing)
    await pass()
    settings.failUpsert = (rows) => rows.length === 1 && rows[0].key === MARKER
    await pass(); await pass()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(console.error).toHaveBeenCalledWith('[cron-health/watchdog] alert retry marker reset failed', expect.objectContaining({ cronKey: 'c1' }))
  })
})

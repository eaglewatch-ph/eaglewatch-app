import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// WRAPPER-level tests: they run the real exported entry the weekly cron route calls (runDoc201BacklogDigest), with the real
// registry reader and the real claim/release/delivered functions, over a fake admin client (the claim RPCs run on fakeClaimsDb, which
// mirrors doc201_digest_claim_take/_delivered/_release). Only the senders are mocked. Reverting the production wiring (the gate read,
// the delivery-disabled release and cadence release, the delivered marker) turns these red.

const KIND = 'doc201.license_offscreen_digest'
const WEEK_KEY = '2026-W46' // the week 9-15 Nov 2026, reported on Monday 16 Nov
const WEEK_RUN = '2026-W47' // the ISO week the cron runs in (Monday 16 Nov 2026)

type Registry = { error: unknown; fullReadError: boolean; row: { enabled: boolean; email_digest_cadence?: string } | null }
const registry: Registry = { error: null, fullReadError: false, row: { enabled: true } }
// Rows of the overdue-document read (employee_document_records): empty by default, so no supervisor digest is built.
let docRows: unknown[] = []
// The email cadence slots the REAL digestCadenceGate claims through try_claim_email_throttle (held keys; granted once, then denied).
const slots = new Set<string>()
const claims = fakeClaimsDb() // doc201_digest_claims through the claim RPCs
const held = { has: (week: string) => claims.rows.has(`license_offscreen_digest|${week}`), get size() { return claims.rows.size } }

const changeRow = { id: 7, employee_id: 'e1', old_expiry: '2026-03-01', new_expiry: '2028-03-01', changed_at: '2026-11-10T03:00:00Z', employees: { full_name: 'Test Guard', guard_code: 'G-0001' } }

function builder(table: string) {
  const settle = (): { data: unknown; error: unknown } => {
    if (table === 'notification_registry') {
      // A failed read: the shared memo reader (fetchAllRows) serves its last good copy, else an empty map it does NOT cache.
      // fullReadError fails ONLY the full-table read (the single-row enabled check still answers).
      if (registry.fullReadError) return { data: null, error: { message: 'full read failed' } }
      return { data: registry.error || !registry.row ? [] : [{ source: 'admin', key: KIND, ...registry.row }], error: registry.error }
    }
    if (table === 'doc201_license_changes') return { data: [changeRow], error: null }
    if (table === 'employee_document_records') return { data: docRows, error: null }
    return { data: [], error: null }
  }
  const b: unknown = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(settle()).then(res, rej)
      if (prop === 'maybeSingle') return async () => (registry.error ? { data: null, error: registry.error } : { data: registry.row, error: null })
      return () => b
    },
  })
  return b
}
const admin = { from: (t: string) => builder(t), rpc: async (fn: string, args: Record<string, unknown>) => {
    if (fn === 'try_claim_email_throttle') {
      const key = String(args.p_key)
      if (slots.has(key)) return { data: false, error: null }
      slots.add(key)
      return { data: true, error: null }
    }
    return fn.startsWith('doc201_digest_claim_') ? claims.rpc(fn, args) : { data: [], error: null }
  } }

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
// The gate is a spy that grants by default; the cadence-slot test switches it to the REAL gate (registry read + email slot claim).
// releaseCadenceWhenNoEmail is mocked as the one-line rule it is (its own unit tests live in digest-cadence.test.ts) so the release lands on the spy.
vi.mock('@/lib/notifications/digest-cadence', () => {
  const releaseDigestCadence = vi.fn(async (_source: string, _kind: string) => {})
  const digestCadenceGate = vi.fn(async (_source?: string, _kind?: string): Promise<{ send: true } | { send: false; reason: 'off' | 'held' }> => ({ send: true }))
  const releaseCadenceWhenNoEmail = vi.fn(async (source: string, kind: string, gate: { send: boolean }, result: { emailSent: boolean }) => {
    if (gate.send && result.emailSent === false) await releaseDigestCadence(source, kind)
  })
  return {
    digestCadenceGate,
    releaseDigestCadence,
    releaseCadenceWhenNoEmail,
    // The shared per-run slot, mirrored over the mocked gate and release (its own unit tests live in digest-cadence.test.ts).
    createDigestRunCadence: (source: string, kind: string) => {
      let gateP: Promise<{ send: boolean }> | null = null
      let emailed = false
      let threw = false
      const gate = () => (gateP ??= digestCadenceGate(source, kind))
      return {
        gate,
        send: async (fn: (g: { send: boolean }) => Promise<{ emailSent: boolean }>) => {
          const g = await gate()
          try { const r = await fn(g); if (r.emailSent) emailed = true; return r } catch (e) { threw = true; throw e }
        },
        finish: async () => { if (gateP && !emailed && !threw) await releaseCadenceWhenNoEmail(source, kind, await gateP, { emailSent: false }) },
      }
    },
  }
})

import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { getNotificationMeta, getNotificationMetaStrict, invalidateRegistryMemo } from '@/lib/notifications/registry'
import { digestCadenceGate, releaseDigestCadence } from '@/lib/notifications/digest-cadence'
import { runDoc201BacklogDigest } from '../backlog-digest-sweep'
import { DOC201_DIGEST_CLAIM_STALE_SECONDS } from '../digest-claims'
import { fakeClaimsDb } from './digest-claims-fake'

const notify = vi.mocked(notifyAdmins)
const notifySups = vi.mocked(notifySupervisors)
const delivered = { inAppExpected: true, inAppRowId: 'row-1', emailSent: true }
const inAppOnly = { inAppExpected: true, inAppRowId: 'row-1', emailSent: false } // in-app row written, no email left (0 recipients / every send failed)
const deliveryDisabled = { inAppExpected: false, inAppRowId: null, skipped: 'disabled' as const, emailSent: false }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-16T01:00:00Z')) // Monday 09:00 PHT
  registry.error = null
  registry.fullReadError = false
  registry.row = { enabled: true }
  slots.clear()
  claims.rows.clear()
  claims.down.take = false; claims.down.delivered = false; claims.down.release = false
  claims.calls.length = 0
  invalidateRegistryMemo()
  notify.mockReset()
  notifySups.mockReset()
  docRows = []
  vi.mocked(digestCadenceGate).mockClear().mockResolvedValue({ send: true })
  vi.mocked(releaseDigestCadence).mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('runDoc201BacklogDigest: the weekly licence notice claim and delivery', () => {
  it('a failed registry SELECT takes no claim, sends nothing and reports the fail-closed status', async () => {
    registry.error = { message: 'connection reset' }
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'send_failed', count: 0 })
    expect(held.size).toBe(0)
    expect(notify).not.toHaveBeenCalled()
  })

  it('a kind switched off at the gate takes no claim and reports disabled', async () => {
    registry.row = { enabled: false }
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'disabled', count: 0 })
    expect(held.size).toBe(0)
    expect(notify).not.toHaveBeenCalled()
  })

  it('the gate says enabled but delivery reports the kind disabled: the claim is released, status is disabled, and a re-run the same week sends', async () => {
    notify.mockResolvedValueOnce(deliveryDisabled)
    const first = await runDoc201BacklogDigest()
    expect(first.license_offscreen).toEqual({ status: 'disabled', count: 1 })
    expect(held.size).toBe(0) // not stuck on already_sent

    notify.mockResolvedValueOnce(delivered)
    const second = await runDoc201BacklogDigest()
    expect(second.license_offscreen).toEqual({ status: 'sent', count: 1 })
    expect(notify).toHaveBeenCalledTimes(2)
    expect(held.has(WEEK_KEY)).toBe(true)
  })

  it('a delivery-disabled result whose claim release fails is reported as a failure, not as sent or disabled', async () => {
    notify.mockResolvedValueOnce(deliveryDisabled)
    claims.down.release = true
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'send_failed', count: 1 })
  })

  it('the normal enabled path keeps the claim and reports sent; a re-run the same week does not send again', async () => {
    notify.mockResolvedValue(delivered)
    const first = await runDoc201BacklogDigest()
    expect(first.license_offscreen).toEqual({ status: 'sent', count: 1 })
    expect(held.has(WEEK_KEY)).toBe(true)
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: KIND }))

    const second = await runDoc201BacklogDigest()
    expect(second.license_offscreen).toEqual({ status: 'already_sent', count: 1 })
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('a send that throws (in-app row not written) releases the claim and reports send_failed', async () => {
    notify.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: false })
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'send_failed', count: 1 })
    expect(held.size).toBe(0)
  })

  it('the normal path marks the week delivered, and only after notifyAdmins returned', async () => {
    notify.mockResolvedValue(delivered)
    await runDoc201BacklogDigest()
    expect(claims.rows.get(`license_offscreen_digest|${WEEK_KEY}`)?.delivered).toBe(true)
    expect(claims.calls.map((c) => c.fn)).toEqual(['doc201_digest_claim_take', 'doc201_digest_claim_delivered'])
  })

  it('notifyAdmins is called with the strict registry opt-in (a failed registry read after the claim must throw, not send in-app only)', async () => {
    notify.mockResolvedValue(delivered)
    await runDoc201BacklogDigest()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: KIND, strictRegistry: true }))
  })

  it('a strict registry failure inside notifyAdmins releases the claim and reports send_failed; the next run sends', async () => {
    notify.mockRejectedValueOnce(new Error('notification registry read failed'))
    const first = await runDoc201BacklogDigest()
    expect(first.license_offscreen).toEqual({ status: 'send_failed', count: 1 })
    expect(held.size).toBe(0)
    notify.mockResolvedValueOnce(delivered)
    expect((await runDoc201BacklogDigest()).license_offscreen).toEqual({ status: 'sent', count: 1 })
  })

  it('send fails and the release fails too: a re-run inside the stale window is in_progress; after it the week is reclaimed and delivered (#1904)', async () => {
    notify.mockRejectedValueOnce(new Error('db down'))
    claims.down.release = true
    expect((await runDoc201BacklogDigest()).license_offscreen).toEqual({ status: 'send_failed', count: 1 })
    claims.down.release = false

    claims.advance(DOC201_DIGEST_CLAIM_STALE_SECONDS - 1)
    expect((await runDoc201BacklogDigest()).license_offscreen).toEqual({ status: 'in_progress', count: 1 })
    expect(notify).toHaveBeenCalledTimes(1)

    claims.advance(2)
    notify.mockResolvedValueOnce(delivered)
    expect((await runDoc201BacklogDigest()).license_offscreen).toEqual({ status: 'sent', count: 1 })
    expect(notify).toHaveBeenCalledTimes(2)
    expect((await runDoc201BacklogDigest()).license_offscreen).toEqual({ status: 'already_sent', count: 1 })
  })

  it('a failed delivered-mark still reports sent but raises deliveredMarkFailed', async () => {
    vi.mocked(notify).mockResolvedValue(delivered)
    claims.down.delivered = true
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'sent', count: 1, deliveredMarkFailed: true })
  })
})

describe('runDoc201BacklogDigest: the email cadence slot (#1919)', () => {
  it('delivery reports disabled after the cadence gate granted the slot: the slot is given back with the week claim', async () => {
    notify.mockResolvedValueOnce(deliveryDisabled)
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'disabled', count: 1 })
    expect(releaseDigestCadence).toHaveBeenCalledTimes(1)
    expect(releaseDigestCadence).toHaveBeenCalledWith('admin', KIND)
  })

  it('the gate answered held (no slot taken): nothing to give back', async () => {
    vi.mocked(digestCadenceGate).mockResolvedValue({ send: false, reason: 'held' })
    notify.mockResolvedValueOnce(deliveryDisabled)
    await runDoc201BacklogDigest()
    expect(releaseDigestCadence).not.toHaveBeenCalled()
  })

  it('a send that throws does not release the slot (the email leg may already have gone out)', async () => {
    notify.mockRejectedValueOnce(new Error('boom'))
    await runDoc201BacklogDigest()
    expect(releaseDigestCadence).not.toHaveBeenCalled()
  })

  it('a normal delivery keeps the slot', async () => {
    notify.mockResolvedValueOnce(delivered)
    await runDoc201BacklogDigest()
    expect(releaseDigestCadence).not.toHaveBeenCalled()
  })
})

describe('runDoc201BacklogDigest: the email cadence slot is given back when no email went out (#1953)', () => {
  it('in-app row not written AND no email: the slot is released BEFORE the throw, the week claim is released, send_failed', async () => {
    notify.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: false })
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'send_failed', count: 1 })
    expect(releaseDigestCadence).toHaveBeenCalledTimes(1)
    expect(releaseDigestCadence).toHaveBeenCalledWith('admin', KIND)
    expect(held.size).toBe(0)
  })

  it('in-app row written but zero emails went out: the slot is released and the week is still delivered', async () => {
    notify.mockResolvedValueOnce(inAppOnly)
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'sent', count: 1 })
    expect(releaseDigestCadence).toHaveBeenCalledTimes(1)
    expect(releaseDigestCadence).toHaveBeenCalledWith('admin', KIND)
    expect(held.has(WEEK_KEY)).toBe(true)
    expect(claims.rows.get(`license_offscreen_digest|${WEEK_KEY}`)?.delivered).toBe(true)
  })

  it('an email went out but the in-app row failed: the slot is KEPT (a retry must not email twice), the week is released', async () => {
    notify.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'send_failed', count: 1 })
    expect(releaseDigestCadence).not.toHaveBeenCalled()
    expect(held.size).toBe(0)
  })

  it('notifyAdmins throws: the slot is KEPT (nobody can tell whether an email left)', async () => {
    notify.mockRejectedValueOnce(new Error('boom'))
    const out = await runDoc201BacklogDigest()
    expect(out.license_offscreen).toEqual({ status: 'send_failed', count: 1 })
    expect(releaseDigestCadence).not.toHaveBeenCalled()
  })

  it('the gate held the slot (another run emailed this week): no email is expected and nothing is released', async () => {
    vi.mocked(digestCadenceGate).mockResolvedValue({ send: false, reason: 'held' })
    notify.mockResolvedValueOnce(inAppOnly)
    await runDoc201BacklogDigest()
    expect(releaseDigestCadence).not.toHaveBeenCalled()
  })
})

describe('runDoc201BacklogDigest: a failed full registry read never leaves the email cadence slot held (R1-B1)', () => {
  it('the strict read fails after a warm weekly cadence: no slot held, week claim released, and the retry sends the email leg', async () => {
    const actual = await vi.importActual<typeof import('@/lib/notifications/digest-cadence')>('@/lib/notifications/digest-cadence')
    vi.mocked(digestCadenceGate).mockImplementation(actual.digestCadenceGate)
    registry.row = { enabled: true, email_digest_cadence: 'weekly' }
    await getNotificationMeta('admin', KIND) // a warm instance: the last good copy carries the weekly cadence
    registry.fullReadError = true
    // Like the real notifyAdmins: a strictRegistry call re-reads the full table and throws when that fails.
    notify.mockImplementation(async (input) => {
      if (input.strictRegistry) await getNotificationMetaStrict('admin', input.type)
      return delivered
    })

    const first = await runDoc201BacklogDigest()
    expect(first.license_offscreen).toEqual({ status: 'send_failed', count: 1 })
    expect(slots.size).toBe(0) // the failed run held no cadence slot
    expect(held.size).toBe(0) // and gave the week back

    registry.fullReadError = false
    const second = await runDoc201BacklogDigest()
    expect(second.license_offscreen).toEqual({ status: 'sent', count: 1 })
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ type: KIND, restrictChannels: undefined })) // email leg included
    expect(slots.size).toBe(1)
  })
})

// One overdue document at detachment d1 builds one supervisor digest for d1 (the licence notice above is independent of it).
const overdueDoc = { id: 'r1', employee_id: 'e1', expiry_date: '2026-10-01', document_types: { key: 'nbi_clearance' }, employees: { full_name: 'Test Guard', status: 'active', detachment_id: 'd1' } }
const SUP_KIND = 'doc201.expired_backlog_digest'

describe('runDoc201BacklogDigest: the supervisor digests\' email cadence slot (#1996) and provider key (#1995)', () => {
  beforeEach(() => { docRows = [overdueDoc]; notify.mockResolvedValue(delivered) })

  it('every detachment digest emailed nobody: the supervisor slot is given back once at the end of the run', async () => {
    notifySups.mockResolvedValue({ emailSent: false, inAppExpected: true, inAppWritten: true })
    const out = await runDoc201BacklogDigest()
    expect(out.detachments).toBe(1)
    expect(releaseDigestCadence).toHaveBeenCalledTimes(1)
    expect(releaseDigestCadence).toHaveBeenCalledWith('supervisor', SUP_KIND)
  })

  it('a digest that emailed someone keeps the slot', async () => {
    notifySups.mockResolvedValue({ emailSent: true, inAppExpected: true, inAppWritten: true })
    await runDoc201BacklogDigest()
    expect(releaseDigestCadence).not.toHaveBeenCalled()
  })

  it('a notify that throws keeps the slot (an email may already have left) and counts as an error', async () => {
    notifySups.mockRejectedValue(new Error('boom'))
    const out = await runDoc201BacklogDigest()
    expect(out.errors).toBe(1)
    expect(releaseDigestCadence).not.toHaveBeenCalled()
  })

  it('a held gate took no claim, so nothing is released', async () => {
    vi.mocked(digestCadenceGate).mockImplementation(async (source?: string) => (source === 'supervisor' ? { send: false, reason: 'held' } : { send: true }))
    notifySups.mockResolvedValue({ emailSent: false, inAppExpected: true, inAppWritten: true })
    await runDoc201BacklogDigest()
    expect(notifySups).toHaveBeenCalledWith(expect.objectContaining({ restrictChannels: ['in_app'] }))
    expect(releaseDigestCadence).not.toHaveBeenCalledWith('supervisor', SUP_KIND)
  })

  it('passes a stable per-ISO-week, per-site provider key base', async () => {
    notifySups.mockResolvedValue({ emailSent: true, inAppExpected: true, inAppWritten: true })
    await runDoc201BacklogDigest()
    expect(notifySups).toHaveBeenCalledWith(expect.objectContaining({ type: SUP_KIND, idempotencyBase: `${SUP_KIND}:${WEEK_RUN}:d1` }))
  })

  it('the licence notice passes a week-stable key base too, so a released-slot retry of the same week reuses each recipient key', async () => {
    notifySups.mockResolvedValue({ emailSent: true, inAppExpected: true, inAppWritten: true })
    await runDoc201BacklogDigest()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: KIND, idempotencyBase: `${KIND}:${WEEK_KEY}` }))
  })
})

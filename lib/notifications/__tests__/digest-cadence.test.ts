import { describe, it, expect, vi, beforeEach } from 'vitest'

const metaMock = vi.fn()
const claimMock = vi.fn()
const releaseMock = vi.fn()
vi.mock('server-only', () => ({}))
vi.mock('../registry', () => ({ getNotificationMeta: (...a: unknown[]) => metaMock(...a) }))
vi.mock('../email-throttle', () => ({
  claimEmailThrottle: (...a: unknown[]) => claimMock(...a),
  releaseEmailThrottle: (...a: unknown[]) => releaseMock(...a),
}))

import { createDigestRunCadence, digestCadenceGate, digestCadenceKey, releaseCadenceWhenNoEmail, releaseDigestCadence } from '../digest-cadence'

describe('digestCadenceKey', () => {
  it('is prefixed distinctly from throttle: keys so the two claims can never collide', () => {
    expect(digestCadenceKey('admin', 'website.leads_digest')).toBe('cadence:admin:website.leads_digest')
  })
})

describe('digestCadenceGate', () => {
  beforeEach(() => {
    metaMock.mockReset(); claimMock.mockReset(); releaseMock.mockReset()
  })

  it('null cadence → send, no claim taken', async () => {
    metaMock.mockResolvedValue({ email_digest_cadence: null })
    await expect(digestCadenceGate('admin', 'website.leads_digest')).resolves.toEqual({ send: true })
    expect(claimMock).not.toHaveBeenCalled()
  })

  it('undefined cadence (unseeded row) → send, no claim taken', async () => {
    metaMock.mockResolvedValue({})
    await expect(digestCadenceGate('admin', 'website.leads_digest')).resolves.toEqual({ send: true })
    expect(claimMock).not.toHaveBeenCalled()
  })

  it("'off' → held for reason 'off', no claim taken (nothing to release)", async () => {
    metaMock.mockResolvedValue({ email_digest_cadence: 'off' })
    await expect(digestCadenceGate('admin', 'website.leads_digest')).resolves.toEqual({ send: false, reason: 'off' })
    expect(claimMock).not.toHaveBeenCalled()
  })

  it("'daily' → claims the cadence key with a 23h (82800s) interval", async () => {
    metaMock.mockResolvedValue({ email_digest_cadence: 'daily' })
    claimMock.mockResolvedValue(true)
    await expect(digestCadenceGate('admin', 'website.leads_digest')).resolves.toEqual({ send: true })
    expect(claimMock).toHaveBeenCalledWith('cadence:admin:website.leads_digest', 82800)
  })

  it("'weekly' → claims the cadence key with a 167h (601200s) interval", async () => {
    metaMock.mockResolvedValue({ email_digest_cadence: 'weekly' })
    claimMock.mockResolvedValue(true)
    await expect(digestCadenceGate('admin', 'manhour.idof_hours_drift_digest')).resolves.toEqual({ send: true })
    expect(claimMock).toHaveBeenCalledWith('cadence:admin:manhour.idof_hours_drift_digest', 601200)
  })

  it('denied claim → held for reason held', async () => {
    metaMock.mockResolvedValue({ email_digest_cadence: 'daily' })
    claimMock.mockResolvedValue(false)
    await expect(digestCadenceGate('admin', 'website.leads_digest')).resolves.toEqual({ send: false, reason: 'held' })
  })

  it('granted claim (fail-open included, since claimEmailThrottle itself fails open) → send', async () => {
    metaMock.mockResolvedValue({ email_digest_cadence: 'weekly' })
    claimMock.mockResolvedValue(true)
    await expect(digestCadenceGate('supervisor', 'document.expiry_digest')).resolves.toEqual({ send: true })
  })
})

describe('releaseDigestCadence', () => {
  it('releases the cadence-prefixed key for (source, kind)', async () => {
    await releaseDigestCadence('supervisor', 'document.expiry_digest')
    expect(releaseMock).toHaveBeenCalledWith('cadence:supervisor:document.expiry_digest')
  })
  it('never throws even if the underlying release rejects', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (releaseMock as any).mockRejectedValueOnce(new Error('db down'))
    await expect(releaseDigestCadence('admin', 'website.leads_digest')).resolves.toBeUndefined()
  })
})

describe('releaseCadenceWhenNoEmail (#1953)', () => {
  beforeEach(() => { releaseMock.mockReset() })

  it('granted gate + nobody emailed → releases the cadence key', async () => {
    await releaseCadenceWhenNoEmail('admin', 'k.digest', { send: true }, { emailSent: false })
    expect(releaseMock).toHaveBeenCalledWith('cadence:admin:k.digest')
  })
  it('granted gate + an email went out → keeps the slot', async () => {
    await releaseCadenceWhenNoEmail('admin', 'k.digest', { send: true }, { emailSent: true })
    expect(releaseMock).not.toHaveBeenCalled()
  })
  it('held / off gate took no claim → never releases (would free another run\'s slot)', async () => {
    await releaseCadenceWhenNoEmail('admin', 'k.digest', { send: false, reason: 'held' }, { emailSent: false })
    await releaseCadenceWhenNoEmail('admin', 'k.digest', { send: false, reason: 'off' }, { emailSent: false })
    expect(releaseMock).not.toHaveBeenCalled()
  })
})

describe('createDigestRunCadence (#1996)', () => {
  beforeEach(() => {
    metaMock.mockReset(); claimMock.mockReset(); releaseMock.mockReset()
    metaMock.mockResolvedValue({ email_digest_cadence: 'weekly' })
    claimMock.mockResolvedValue(true)
  })

  it('claims lazily and once for any number of sends', async () => {
    const run = createDigestRunCadence('supervisor', 'k.digest')
    expect(claimMock).not.toHaveBeenCalled()
    await run.send(async () => ({ emailSent: true }))
    await run.send(async () => ({ emailSent: true }))
    expect(claimMock).toHaveBeenCalledTimes(1)
  })
  it('passes the gate to each send', async () => {
    claimMock.mockResolvedValue(false)
    const run = createDigestRunCadence('supervisor', 'k.digest')
    const seen: unknown[] = []
    await run.send(async (g) => { seen.push(g); return { emailSent: false } })
    expect(seen).toEqual([{ send: false, reason: 'held' }])
  })
  it('releases the slot when every send of the run emailed nobody', async () => {
    const run = createDigestRunCadence('supervisor', 'k.digest')
    await run.send(async () => ({ emailSent: false }))
    await run.send(async () => ({ emailSent: false }))
    await run.finish()
    expect(releaseMock).toHaveBeenCalledTimes(1)
    expect(releaseMock).toHaveBeenCalledWith('cadence:supervisor:k.digest')
  })
  it('keeps the slot when any send emailed someone', async () => {
    const run = createDigestRunCadence('supervisor', 'k.digest')
    await run.send(async () => ({ emailSent: false }))
    await run.send(async () => ({ emailSent: true }))
    await run.finish()
    expect(releaseMock).not.toHaveBeenCalled()
  })
  it('keeps the slot when a send threw (an email may already have left), and rethrows it', async () => {
    const run = createDigestRunCadence('supervisor', 'k.digest')
    await expect(run.send(async () => { throw new Error('boom') })).rejects.toThrow('boom')
    await run.send(async () => ({ emailSent: false }))
    await run.finish()
    expect(releaseMock).not.toHaveBeenCalled()
  })
  it('a run that never sent never claimed, so finish releases nothing', async () => {
    const run = createDigestRunCadence('supervisor', 'k.digest')
    await run.finish()
    expect(claimMock).not.toHaveBeenCalled()
    expect(releaseMock).not.toHaveBeenCalled()
  })
  it('a held or off gate took no claim, so finish releases nothing', async () => {
    claimMock.mockResolvedValue(false)
    const held = createDigestRunCadence('supervisor', 'k.digest')
    await held.send(async () => ({ emailSent: false }))
    await held.finish()
    metaMock.mockResolvedValue({ email_digest_cadence: 'off' })
    const off = createDigestRunCadence('supervisor', 'k.digest')
    await off.send(async () => ({ emailSent: false }))
    await off.finish()
    expect(releaseMock).not.toHaveBeenCalled()
  })
  it('an unset cadence takes no claim and the release is a harmless no-op delete', async () => {
    metaMock.mockResolvedValue({ email_digest_cadence: null })
    const run = createDigestRunCadence('supervisor', 'k.digest')
    await run.send(async () => ({ emailSent: false }))
    await run.finish()
    expect(claimMock).not.toHaveBeenCalled()
  })
  it('finish never throws, even if the release rejects', async () => {
    releaseMock.mockRejectedValue(new Error('db down'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const run = createDigestRunCadence('supervisor', 'k.digest')
    await run.send(async () => ({ emailSent: false }))
    await expect(run.finish()).resolves.toBeUndefined()
  })
})

import { describe, it, expect, vi, beforeEach } from 'vitest'
const h = vi.hoisted(() => ({ ensure: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/critical-incidents/ensure-share-link', () => ({ ensureCiShareLinkForEmail: h.ensure }))
import { resolveIncidentShareLink, onceAsync } from './incident-share-link'

const base = { incidentId: 'i1', userId: 'u1', allClientEmails: ['c@client.ph'], to: ['c@client.ph'], cc: [], bcc: [] }
beforeEach(() => { vi.clearAllMocks(); h.ensure.mockResolvedValue({ url: 'https://x/t', expiresAt: 'e', minted: true }) })

describe('resolveIncidentShareLink', () => {
  it('client on the email + delivery available → ensures the link', async () => {
    const r = await resolveIncidentShareLink({ ...base, deliveryAvailable: async () => true })
    expect(h.ensure).toHaveBeenCalledWith('i1', 'u1')
    expect(r?.url).toBe('https://x/t')
  })
  it('flag off / no key / paused (delivery unavailable) → never mints', async () => {
    expect(await resolveIncidentShareLink({ ...base, deliveryAvailable: async () => false })).toBeNull()
    expect(h.ensure).not.toHaveBeenCalled()
  })
  it('no client audience → neither reads delivery nor mints', async () => {
    const deliveryAvailable = vi.fn(async () => true)
    expect(await resolveIncidentShareLink({ ...base, to: ['ops@eaglewatch.ph'], deliveryAvailable })).toBeNull()
    expect(deliveryAvailable).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
  })
  it('a client only on BCC still counts', async () => {
    await resolveIncidentShareLink({ ...base, to: ['ops@eaglewatch.ph'], bcc: ['c@client.ph'], deliveryAvailable: async () => true })
    expect(h.ensure).toHaveBeenCalled()
  })
})

describe('onceAsync', () => {
  it('runs the function once and shares the promise', async () => {
    const fn = vi.fn(async () => true)
    const once = onceAsync(fn)
    expect(await Promise.all([once(), once(), once()])).toEqual([true, true, true])
    expect(fn).toHaveBeenCalledTimes(1)
  })
  it('does not cache a rejection: the next call retries', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error('blip')).mockResolvedValueOnce(true)
    const once = onceAsync(fn)
    await expect(once()).rejects.toThrow('blip')
    expect(await once()).toBe(true)
    expect(fn).toHaveBeenCalledTimes(2)
  })
  it('callers already waiting on a rejecting run all share its rejection (one run); only a later call retries', async () => {
    const err = new Error('blip')
    const fn = vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce(true)
    const once = onceAsync(fn)
    const settled = await Promise.allSettled([once(), once(), once()])
    expect(settled.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(settled.map((r) => (r as PromiseRejectedResult).reason)).toEqual([err, err, err])
    expect(fn).toHaveBeenCalledTimes(1)   // concurrent callers do not each retry
    expect(await once()).toBe(true)         // the next call after the rejection retries
    expect(fn).toHaveBeenCalledTimes(2)
  })
})

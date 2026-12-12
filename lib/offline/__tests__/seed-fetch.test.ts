// seed-fetch keeps the contract the Server Actions had: the parsed value on
// success, a REJECTION on a non-OK answer or a network failure (so
// refreshPickerCache's catch keeps the prior cache), never a cached read.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  fetchOfflineIdentity, fetchPickerSeedScope, OFFLINE_IDENTITY_URL, PICKER_SEED_SCOPE_URL,
} from '../seed-fetch'

const fetchMock = vi.fn()
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock) })
afterEach(() => vi.unstubAllGlobals())

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

describe.each([
  ['fetchOfflineIdentity', fetchOfflineIdentity, OFFLINE_IDENTITY_URL, { userId: 'u1' }],
  ['fetchPickerSeedScope', fetchPickerSeedScope, PICKER_SEED_SCOPE_URL, { accessibleDetachmentIds: ['d1'], canSeedEmployees: true }],
] as const)('%s', (_name, fn, url, body) => {
  it('GETs its route uncached and resolves the parsed body', async () => {
    fetchMock.mockResolvedValue(ok(body))
    await expect(fn()).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledWith(url, { cache: 'no-store', credentials: 'same-origin' })
  })
  it('hands a caller abort signal to fetch, so a timed-out seed cancels the request', async () => {
    fetchMock.mockResolvedValue(ok(body))
    const signal = new AbortController().signal
    await fn(signal)
    expect(fetchMock).toHaveBeenCalledWith(url, { cache: 'no-store', credentials: 'same-origin', signal })
  })
  it('rejects on a non-OK answer', async () => {
    fetchMock.mockResolvedValue(new Response('{"error":"x"}', { status: 500 }))
    await expect(fn()).rejects.toThrow(/500/)
  })
  it('rejects on a network failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(fn()).rejects.toThrow(/Failed to fetch/)
  })
})

it('a signed-out identity (JSON null) resolves to null', async () => {
  fetchMock.mockResolvedValue(ok(null))
  await expect(fetchOfflineIdentity()).resolves.toBeNull()
})

it('the offline seed path imports no Server Action module', () => {
  for (const f of ['seed-fetch.ts', 'picker-cache.ts']) {
    const src = readFileSync(join(__dirname, '..', f), 'utf8')
    const imports = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports.length, f).toBeGreaterThan(0)
    for (const spec of imports) expect(spec, f).not.toMatch(/identity-action|picker-seed-scope|offline-identity/)
  }
})

// The precached /offline hub has no QueueRunner: QueuePendingList reaching run-queue would ship the drain core (upload transport, thumbnailing, Sentry, draft
// storage) to a page that never drains. The retry rule it shows lives in the pure retry-schedule module.
it('the offline hub queue list does not import the drain core (run-queue)', () => {
  const src = readFileSync(join(__dirname, '../../../components/offline/QueuePendingList.tsx'), 'utf8')
  const imports = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
  expect(imports).toContain('@/lib/offline/retry-schedule')
  for (const spec of imports) expect(spec).not.toMatch(/run-queue/)
})

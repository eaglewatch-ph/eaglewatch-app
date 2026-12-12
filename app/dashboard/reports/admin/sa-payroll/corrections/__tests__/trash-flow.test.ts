import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeWith, so, uid, SA } from '@/__tests__/lib/sa-payroll/corrections/fake-admin'

// The REAL applySoundoffCorrection, the REAL gate (requireCorrectorTier / assertNotOwnRecord), the REAL preview engine over an
// in-memory Supabase. Faked: Supabase itself, the apply RPC wrapper (its status mapper stays real), logAuditEvent, next/cache,
// the rate limiter and the two lookups behind the access snapshot. This is the Trash-flow contract:
//   * a Trash fix makes the sound-off page 404, so its path is NEVER revalidated (the dialog sends the admin to the Corrections
//     page), while the Corrections page IS;
//   * every other kind revalidates the detail path.
const revalidatePath = vi.fn()
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'slow down' }) }))
vi.mock('@/lib/auth', () => ({}))
vi.mock('@/lib/supabase/server', () => ({}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))

const ADMIN_USER = 'user-admin'
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: async () => ({
    userId: ADMIN_USER, roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
    classifications: ['sa'], isActive: true, managerClassifications: [], restrictions: new Set<string>(),
  }),
}))
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: async () => ({ ok: true, ids: new Set<string>() }),
}))

const NOW = Date.parse('2026-05-10T12:00:00Z')
const CID = 'c0000000-0000-4000-8000-000000000001'
const TARGET = uid(1)
let client: unknown
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => client }))

const commitApply = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/commit', async (orig) => {
  const real = await orig<typeof import('@/lib/sa-payroll/corrections/commit')>()
  return {
    ...real,
    commitApply: (...a: unknown[]) => {
      commitApply(...a)
      return Promise.resolve(real.mapRpcResult({ status: 'applied', windows: [{ start: '2026-05-01', end: '2026-05-15' }], created_soundoff_id: null }, 'applied'))
    },
  }
})

import { applySoundoffCorrection, previewSoundoffCorrection } from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'

/** The in-memory sound-off tables, plus a corrections table that records the insert and answers `.select('id').single()`. */
function buildClient() {
  const fake = fakeWith([so(1, 'start', '2026-05-07T00:00:00.000Z')], { tables: { employees: [{ id: SA, full_name: 'Maria Cruz', user_id: null, linked_user_ids: [] }] } })
  return {
    from(table: string) {
      if (table !== 'sa_soundoff_corrections') return (fake.client as { from: (t: string) => unknown }).from(table)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve({ data: { id: CID }, error: null }).then(res)
          return () => b
        },
      })
      return b
    },
  }
}

const DETAIL = `/dashboard/reports/securityassistant/soundoff/${TARGET}`
const CORRECTIONS = '/dashboard/reports/admin/sa-payroll/corrections'
const paths = () => revalidatePath.mock.calls.map((c) => c[0])

async function fingerprintFor(kind: string, proposedLocal: string | null) {
  const p = await previewSoundoffCorrection({ soundoffId: TARGET, kind: kind as never, proposedLocal, reason: 'duplicate start' })
  if (!('preview' in p)) throw new Error(`preview refused: ${JSON.stringify(p)}`)
  return p.preview.fingerprint
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  revalidatePath.mockClear()
  commitApply.mockClear()
  client = buildClient()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.useRealTimers())

describe('Trash flow (real server action)', () => {
  it('a Trash fix revalidates the Corrections page and NEVER the sound-off page it just removed', async () => {
    const expectedFingerprint = await fingerprintFor('trash', null)
    const out = await applySoundoffCorrection({ soundoffId: TARGET, kind: 'trash', proposedLocal: null, reason: 'duplicate start', expectedFingerprint })
    expect(out).toMatchObject({ ok: true })
    expect(commitApply).toHaveBeenCalledTimes(1)
    expect(paths()).toContain(CORRECTIONS)
    expect(paths()).not.toContain(DETAIL)
    expect(paths().some((p) => String(p).includes('/soundoff/'))).toBe(false)
    expect(paths().some((p) => String(p).endsWith('/[id]'))).toBe(false)
  })

  it('a non-Trash fix (mark as a day off) DOES revalidate the sound-off page', async () => {
    const expectedFingerprint = await fingerprintFor('mark_day_off', null)
    const out = await applySoundoffCorrection({ soundoffId: TARGET, kind: 'mark_day_off', proposedLocal: null, reason: 'was a day off', expectedFingerprint })
    expect(out).toMatchObject({ ok: true })
    expect(paths()).toContain(CORRECTIONS)
    expect(paths()).toContain(DETAIL)
  })
})

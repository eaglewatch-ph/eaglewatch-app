import { describe, it, expect, vi } from 'vitest'

// #2034 / #2053: every server action behind an offline-capable report form answers "no signed-in user" by THROWING the
// signed-out Error (lib/auth/signed-out.ts), never redirect('/login'): Next's client reducer navigates on a redirect, which
// unmounts the form and loses the typed report. Nothing else about the actions' auth/role checks changes (those run after).

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
const redirect = vi.fn((url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;replace;${url};307;` }) })
vi.mock('next/navigation', () => ({ redirect: (u: string) => redirect(u), notFound: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  // No session at all: getUser() finds nobody, and the local JWT check (getClaims) has no claims.
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: null } }), getClaims: async () => ({ data: null }) },
    from: () => { throw new Error('no query may run for a signed-out caller') },
  }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
// Augmentation's role/section gates run BEFORE its user check: let them pass so the no-user branch is what is under test.
vi.mock('@/lib/admin-rbac/require', async (orig) => ({ ...(await orig<object>()), requireSectionEdit: async () => ({ ok: true }) }))

import { SIGNED_OUT_DIGEST } from '@/lib/auth/signed-out'

const fd = () => new FormData()
const prev = { error: undefined }

const CASES: Array<[string, () => Promise<unknown>]> = [
  ['submitBeyond12Hours', async () => (await import('@/app/dashboard/reports/beyond-12-hours/actions')).submitBeyond12Hours(prev, fd())],
  ['submitGuardSoundoff (inside its catch-all wrapper)', async () => (await import('@/app/dashboard/reports/guard/soundoff/actions')).submitGuardSoundoff({} as never, fd())],
  ['submitGuardUIR', async () => (await import('@/app/dashboard/reports/guard/uir/actions')).submitGuardUIR(prev, fd())],
  ['submitSASoundoff', async () => (await import('@/app/dashboard/reports/securityassistant/soundoff/actions')).submitSASoundoff({} as never, fd())],
  ['submitSAInspectionDet (McDonald\'s)', async () => (await import('@/app/dashboard/reports/securityassistant/inspection/det/actions')).submitSAInspectionDet(prev, fd())],
  ['submitSAInspectionDet (Planet Sports)', async () => (await import('@/app/dashboard/reports/securityassistant/planet-sports/inspection/det/actions')).submitSAInspectionDet(prev, fd())],
  ['submitSAOtherActivity', async () => (await import('@/app/dashboard/reports/securityassistant/inspection/other/actions')).submitSAOtherActivity(prev, fd())],
  ['submitSACriticalIncident', async () => (await import('@/app/dashboard/reports/securityassistant/critical-incident/actions')).submitSACriticalIncident(prev, fd())],
  ['submitSAInspectionSP (McDonald\'s)', async () => (await import('@/app/dashboard/reports/securityassistant/mcdonalds/inspection/actions')).submitSAInspectionSP(prev, fd())],
  ['submitSAInspectionSP (Planet Sports)', async () => (await import('@/app/dashboard/reports/securityassistant/planet-sports/inspection/actions')).submitSAInspectionSP(prev, fd())],
]

describe('offline-form server actions, no signed-in user', () => {
  it.each(CASES)('%s throws the signed-out Error, not a redirect or a returned error', async (_name, call) => {
    redirect.mockClear()
    const err = await call().then(() => null, (e) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as { digest?: string }).digest).toBe(SIGNED_OUT_DIGEST)
    expect(redirect).not.toHaveBeenCalled()
  })
})

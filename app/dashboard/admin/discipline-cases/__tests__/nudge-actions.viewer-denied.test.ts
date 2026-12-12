import { describe, it, expect, vi, beforeEach } from 'vitest'

// A Discipline viewer (view right, no edit right) must be refused by every nudge action before any
// rate-limit token, recipient lookup or notification is spent. Nudges notify and email the whole
// discipline team, so they need Discipline EDIT like Record action (owner decision 2026-11-12).

const nudgeCaseCore = vi.fn()
const createAdminClient = vi.fn()
const rateGate = vi.fn()
const requireDisciplineEditor = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: (...a: unknown[]) => createAdminClient(...a) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  // The viewer gate passes: proves the actions no longer rely on it.
  requireDisciplineViewer: async () => ({ ok: true, access: { userId: 'viewer' } }),
  requireDisciplineEditor: (...a: unknown[]) => requireDisciplineEditor(...a),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rateGate(...a),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/notifications/registry', () => ({
  getNotificationMeta: async () => ({ enabled: true, channels: ['email'] }),
}))
vi.mock('@/lib/notifications/templates', () => ({
  buildDisciplineNudgeEmail: vi.fn(),
  buildDisciplineNudgeDigestEmail: vi.fn(),
}))
vi.mock('@/lib/discipline/nudge-core', () => ({
  nudgeCaseCore: (...a: unknown[]) => nudgeCaseCore(...a),
  emailDisciplineRecipients: vi.fn(),
  resolveDisciplineRecipients: async () => ['r1'],
  NUDGE_KIND: 'discipline_nudge',
  APP_URL: 'https://example.test',
}))

import { nudgeDisciplineCase, nudgeDisciplineCases, nudgeAllStalledCases } from '../nudge-actions'

beforeEach(() => {
  vi.clearAllMocks()
  rateGate.mockResolvedValue({ allowed: true })
  // The shared denial text of requireDisciplineEditor (its other callers void / edit IAS records).
  requireDisciplineEditor.mockResolvedValue({ ok: false, error: 'Only Discipline staff can void or edit IAS records.' })
})

describe('discipline nudge actions: a viewer without edit is denied', () => {
  it.each([
    ['nudgeDisciplineCase', () => nudgeDisciplineCase({ iasId: 'ias-1' })],
    ['nudgeDisciplineCases', () => nudgeDisciplineCases({ iasIds: ['ias-1', 'ias-2'] })],
    ['nudgeAllStalledCases', () => nudgeAllStalledCases()],
  ])('%s refuses with nudge wording and does no work', async (_name, run) => {
    const res = await run()
    expect(res).toEqual({ ok: false, error: 'Only Discipline editors can send nudges.' })
    expect(rateGate).not.toHaveBeenCalled()
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(nudgeCaseCore).not.toHaveBeenCalled()
  })

  it.each([
    ['nudgeDisciplineCase', () => nudgeDisciplineCase({ iasId: 'ias-1' })],
    ['nudgeDisciplineCases', () => nudgeDisciplineCases({ iasIds: ['ias-1'] })],
    ['nudgeAllStalledCases', () => nudgeAllStalledCases()],
  ])('%s keeps the unauthenticated text as is', async (_name, run) => {
    requireDisciplineEditor.mockResolvedValue({ ok: false, error: 'Not authenticated.' })
    expect(await run()).toEqual({ ok: false, error: 'Not authenticated.' })
    expect(rateGate).not.toHaveBeenCalled()
  })
})

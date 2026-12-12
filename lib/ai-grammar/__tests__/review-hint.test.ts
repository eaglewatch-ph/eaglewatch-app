// reviewHint: the ONE server-side hint behind the UIR and CI AI-review UI (3a final review, 3c, 3d-1).
// The kind's switch admits the viewer (modeAllows, same super-admin source as the server actions) AND the
// 'reports-sa' classification EDIT axis passes. A hint, not the gate — it never redirects or throws and fails CLOSED.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getGrammarModes = vi.fn()
const getAdminAccess = vi.fn()
const requireSectionEdit = vi.fn()
vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes: (...a: unknown[]) => getGrammarModes(...a) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: (...a: unknown[]) => getAdminAccess(...a) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (...a: unknown[]) => requireSectionEdit(...a) }))

import { reviewHint } from '../review-hint'

type ModeKey = 'uir_review' | 'ci_review'
const MODES = { ci_review: 'on', uir_review: 'on', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' }
beforeEach(() => {
  vi.clearAllMocks()
  getGrammarModes.mockResolvedValue(MODES)
  getAdminAccess.mockResolvedValue({ isSuperAdmin: false })
  requireSectionEdit.mockResolvedValue({ ok: true, access: {} })
})

describe.each(['uir_review', 'ci_review'] as ModeKey[])('reviewHint(%s)', (key) => {
  it('true when the switch admits the viewer and the reports-sa edit axis passes', async () => {
    expect(await reviewHint(key)).toBe(true)
    expect(requireSectionEdit).toHaveBeenCalledWith('reports-sa')
  })
  it('false when the classification is read-only on reports-sa (edit axis denies)', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await reviewHint(key)).toBe(false)
  })
  it('false when the switch is Off', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, [key]: 'off' })
    expect(await reviewHint(key)).toBe(false)
  })
  it('Pilot admits only a super admin', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, [key]: 'pilot' })
    expect(await reviewHint(key)).toBe(false)
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true })
    expect(await reviewHint(key)).toBe(true)
  })
  it('reads only its own switch (the other review switch and the filing switches do not matter)', async () => {
    const other: ModeKey = key === 'uir_review' ? 'ci_review' : 'uir_review'
    getGrammarModes.mockResolvedValue({ ...MODES, [key]: 'off', [other]: 'on', uir_filing: 'on', ci_filing: 'on' })
    expect(await reviewHint(key)).toBe(false)
  })
  it('fails closed (false, no throw) when the edit-axis lookup throws', async () => {
    requireSectionEdit.mockRejectedValue(new Error('boom'))
    await expect(reviewHint(key)).resolves.toBe(false)
  })
  it('fails closed when the switch read itself rejects', async () => {
    getGrammarModes.mockRejectedValue(new Error('settings down'))
    await expect(reviewHint(key)).resolves.toBe(false)
  })
  it('fails closed when the access lookup rejects', async () => {
    getAdminAccess.mockRejectedValue(new Error('access down'))
    await expect(reviewHint(key)).resolves.toBe(false)
  })

  // MUTATION: serialise the awaits (await each collaborator one after the other) -> red.
  it('starts all three lookups before any of them resolves (parallel, not serial)', async () => {
    const deferred = <T,>() => {
      let resolve!: (v: T) => void
      const promise = new Promise<T>((r) => { resolve = r })
      return { promise, resolve }
    }
    const modes = deferred<typeof MODES>()
    const access = deferred<{ isSuperAdmin: boolean }>()
    const edit = deferred<{ ok: true; access: object }>()
    getGrammarModes.mockReturnValue(modes.promise)
    getAdminAccess.mockReturnValue(access.promise)
    requireSectionEdit.mockReturnValue(edit.promise)

    const hint = reviewHint(key)
    await Promise.resolve()
    expect(getGrammarModes).toHaveBeenCalledTimes(1)
    expect(getAdminAccess).toHaveBeenCalledTimes(1)
    expect(requireSectionEdit).toHaveBeenCalledTimes(1)

    modes.resolve(MODES)
    access.resolve({ isSuperAdmin: false })
    edit.resolve({ ok: true, access: {} })
    await expect(hint).resolves.toBe(true)
  })
})

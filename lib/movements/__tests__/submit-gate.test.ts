import { describe, it, expect, vi, beforeEach } from 'vitest'

// submitMovement's inner classification gate defaults to requireSectionEdit('deployment'). The one caller
// that lives under another section and builds a fixed movement itself (Manhour DAR relief) passes
// gatedBy 'manhour'. The gate is never skipped, and any other value fails closed (the type is not a runtime
// check, and the old module was a public server action).

const { requireSectionEdit, rateGate } = vi.hoisted(() => ({
  requireSectionEdit: vi.fn(),
  rateGate: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rateGate(...a),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
// A FormData that names a movementType parses to a payload; anything else (the empty FormData above) keeps the real parse failure.
vi.mock('@/lib/movements/payload', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/movements/payload')>()
  return {
    ...real,
    parseMovementPayload: (fd: FormData) =>
      fd.get('movementType')
        ? { ok: true, payload: { movement_type: String(fd.get('movementType')), detachment_id: 'det-1', guard_id: 'guard-1', effective_date: '2026-10-01' }, attachments: [] }
        : real.parseMovementPayload(fd),
  }
})

import { submitMovement } from '../submit'
import { COMMIT_REFUSED_MESSAGE } from '@/lib/movements/status-transitions'

const DENIED = { ok: false as const, error: 'Read-only access for your classification' }

beforeEach(() => {
  vi.clearAllMocks()
  rateGate.mockResolvedValue({ allowed: true })
})

describe('submitMovement inner section gate', () => {
  it.each([
    [undefined, 'deployment'],
    ['manhour', 'manhour'],
  ] as const)('gatedBy %s asks requireSectionEdit(%s) and returns its denial untouched', async (gatedBy, key) => {
    requireSectionEdit.mockResolvedValue(DENIED)
    const res = await submitMovement(new FormData(), { audience: 'admin', ...(gatedBy ? { gatedBy } : {}) })
    expect(requireSectionEdit).toHaveBeenCalledTimes(1)
    expect(requireSectionEdit).toHaveBeenCalledWith(key)
    expect(res).toEqual(DENIED)
  })

  it.each(['reports-supervisor', 'nonexistent', 'constructor', '__proto__', '', null, 42])(
    'an out-of-allowlist gatedBy %j fails closed without reaching any section gate',
    async (bad) => {
      requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
      const res = await submitMovement(new FormData(), { audience: 'admin', gatedBy: bad as never })
      expect(res).toEqual({ ok: false, error: 'Not permitted' })
      expect(requireSectionEdit).not.toHaveBeenCalled()
    },
  )

  it('a manhour caller is NOT refused for lacking Deployment edit', async () => {
    requireSectionEdit.mockImplementation(async (k: string) => (k === 'manhour' ? { ok: true, access: { isAdmin: true } } : DENIED))
    const res = await submitMovement(new FormData(), { audience: 'admin', gatedBy: 'manhour' }).catch((e: unknown) => e)
    // Past the gate the body needs data this stub cannot fake; what must not happen is the section denial.
    expect(res).not.toEqual(DENIED)
    expect(requireSectionEdit).toHaveBeenCalledWith('manhour')
  })

  it('the default still denies an admin restricted from Deployment', async () => {
    requireSectionEdit.mockImplementation(async (k: string) => (k === 'manhour' ? { ok: true, access: { isAdmin: true } } : DENIED))
    const res = await submitMovement(new FormData(), { audience: 'admin' })
    expect(res).toEqual(DENIED)
  })

  // The Manhour key may only file the relief loan: without reliefCoverage the call would take plain gm_file_movement with whatever
  // movementType the FormData carries, under only the Manhour edit right.
  it.each(['resigned','assignment_order', 'on_duty_borrowed'])(
    'gatedBy manhour WITHOUT reliefCoverage refuses a parsed %s filing before any upload or rpc',
    async (type) => {
      requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
      const fd = new FormData()
      fd.set('movementType', type)
      const res = await submitMovement(fd, { audience: 'admin', gatedBy: 'manhour' })
      expect(res).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
      expect(requireSectionEdit).toHaveBeenCalledWith('manhour')
    },
  )
})

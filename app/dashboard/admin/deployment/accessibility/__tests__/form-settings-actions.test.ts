import { describe, it, expect, vi, beforeEach } from 'vitest'

// Failures caught: a non-admin-tier or view-only editor changing the guard form for every guard; a crafted save writing a hidden locked
// field or an over-cap text; an editor losing a concurrent save silently; a not-yet-migrated database showing a raw error.

const requireAdminSectionEdit = vi.fn()
const rpc = vi.fn()
const revalidatePath = vi.fn()

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: (...a: unknown[]) => requireAdminSectionEdit(...a) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: (...a: unknown[]) => rpc(...a) }) }))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))

import { saveAccessibilityFormSettings } from '../form-settings-actions'
import { DEFAULT_FORM_SETTINGS } from '@/lib/accessibility/form-settings'

beforeEach(() => {
  vi.clearAllMocks()
  requireAdminSectionEdit.mockResolvedValue({ ok: true, access: {} })
  rpc.mockResolvedValue({ data: { revision: 4, updatedAt: '2026-11-24T01:00:00Z' }, error: null })
})

describe('saveAccessibilityFormSettings', () => {
  it('a caller the admin-tier + Deployment-edit gate refuses writes nothing', async () => {
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const r = await saveAccessibilityFormSettings(DEFAULT_FORM_SETTINGS, 3)
    expect(r).toEqual({ error: "You don't have permission to change the form." })
    expect(rpc).not.toHaveBeenCalled()
    expect(requireAdminSectionEdit).toHaveBeenCalledWith('deployment', expect.any(String))
  })

  it('an allowed editor saves once with the expected revision, a locked field forced required, and the two pages revalidated', async () => {
    const r = await saveAccessibilityFormSettings({ fields: { civil_status: { status: 'hidden' }, city: { status: 'hidden' } } }, 3)
    expect(r).toEqual({ ok: true, revision: 4, updatedAt: '2026-11-24T01:00:00Z' })
    expect(rpc).toHaveBeenCalledTimes(1)
    const [fn, args] = rpc.mock.calls[0] as [string, { p_settings: typeof DEFAULT_FORM_SETTINGS; p_expected_revision: number }]
    expect(fn).toBe('save_accessibility_form_settings')
    expect(args.p_expected_revision).toBe(3)
    expect(args.p_settings.fields.civil_status.status).toBe('required')
    expect(args.p_settings.fields.city.status).toBe('hidden')
    expect(revalidatePath).toHaveBeenCalledWith('/accessibility/new')
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/admin/deployment/accessibility')
  })

  it('an over-cap label is refused with a fixed message and nothing is sent', async () => {
    const r = await saveAccessibilityFormSettings({ fields: { city: { label: 'Q'.repeat(121) } } }, 0)
    expect(r).toEqual({ error: 'Text too long: City (max 120 characters).' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a stale revision comes back as a conflict the editor can explain', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'accessibility_form_conflict' } })
    const r = await saveAccessibilityFormSettings(DEFAULT_FORM_SETTINGS, 1)
    expect(r).toMatchObject({ conflict: true, error: expect.stringContaining('Someone else saved the form') })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a database without the RPC yet says "not set up", never the raw error', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.save_accessibility_form_settings' } })
    expect(await saveAccessibilityFormSettings(DEFAULT_FORM_SETTINGS, 0)).toEqual({ error: 'The form settings are not set up yet.' })
  })

  it('an unexpected database error shows fixed retry text, not its message', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'secret internals' } })
    const r = await saveAccessibilityFormSettings(DEFAULT_FORM_SETTINGS, 0)
    expect(JSON.stringify(r)).not.toContain('secret')
  })
})

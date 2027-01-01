import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

// The failures caught: a lost read on these pages passed off as a blank name or as the built-in weights (which Save
// would then write over the real ones), and a load-failed box with no way to try again.
const m = vi.hoisted(() => ({
  read: { data: null as unknown, error: null as unknown },
  mismatches: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }), usePathname: () => '/' }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: vi.fn(async () => ({})), requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/admin-rbac/access', () => ({ canEditSection: () => true }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => m.read }) }) }) }),
}))
vi.mock('@/lib/fit/data', () => ({ loadMismatchedDeployments: m.mismatches }))
vi.mock('../FitGuardClient', () => ({ FitGuardClient: ({ initialGuardLabel }: { initialGuardLabel: string | null }) => <div data-testid="label">{initialGuardLabel}</div> }))
vi.mock('../settings/actions', () => ({ saveFitWeights: vi.fn(), geocodeAssignablePool: vi.fn() }))

import FitPage from '../page'
import FitSettingsPage from '../settings/page'
import MismatchesPage from '../mismatches/page'

const LOST = { data: null, error: { code: '57014', message: 'timeout' } }
const GUARD_ID = '00000000-0000-4000-8000-000000000001'
let logged: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  m.read = { data: null, error: null }
  logged = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { cleanup(); logged.mockRestore() })

describe('Guard Fit pages when a read is lost', () => {
  it('says the chosen guard name could not be loaded, and logs it', async () => {
    m.read = LOST
    render(await FitPage({ searchParams: Promise.resolve({ employeeId: GUARD_ID }) }))
    expect(screen.getByTestId('label').textContent).toBe("Guard name couldn't be loaded")
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('[guard-fit]'), { guardId: GUARD_ID, error: LOST.error })
  })

  // ?employeeId= is typed by whoever opens the link: a name there must not reach the log.
  it('treats an employeeId that is not a uuid as no guard, and logs nothing', async () => {
    m.read = LOST
    render(await FitPage({ searchParams: Promise.resolve({ employeeId: 'Demoname' }) }))
    expect(screen.getByTestId('label').textContent).toBe('')
    expect(logged).not.toHaveBeenCalled()
  })

  it('shows Retry instead of a weights form when the saved weights could not be read', async () => {
    m.read = LOST
    const { rerender } = render(await FitSettingsPage())
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the saved weights.")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByRole('slider')).toBeNull()
    // Retry that works: the sliders start from what was read.
    m.read = { data: null, error: null }
    rerender(await FitSettingsPage())
    expect(screen.getAllByRole('slider')[0].getAttribute('aria-valuenow')).toBe('35')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the moved sliders when a later read of the saved weights is lost', async () => {
    const { rerender } = render(await FitSettingsPage())
    fireEvent.keyDown(screen.getAllByRole('slider')[0], { key: 'ArrowRight' })
    m.read = LOST
    rerender(await FitSettingsPage())
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the saved weights.")
    expect(screen.getAllByRole('slider')[0].getAttribute('aria-valuenow')).toBe('36')
  })

  // Nothing was moved: sliders left on the old read would offer Save, which writes it over the newer weights.
  it('follows a newer read on an untouched form after a lost one', async () => {
    const { rerender } = render(await FitSettingsPage())
    m.read = LOST
    rerender(await FitSettingsPage())
    m.read = { data: { value: JSON.stringify({ distance: 0.6 }) }, error: null }
    rerender(await FitSettingsPage())
    expect(screen.getAllByRole('slider')[0].getAttribute('aria-valuenow')).toBe('60')
    expect((screen.getByRole('button', { name: 'Save weights' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the form when no weights were ever saved', async () => {
    render(await FitSettingsPage())
    expect(screen.getByRole('button', { name: 'Save weights' })).toBeTruthy()
  })

  it('offers Retry when the guards who do not fit could not be loaded', async () => {
    m.mismatches.mockRejectedValue(new Error('timeout'))
    render(await MismatchesPage())
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })
})

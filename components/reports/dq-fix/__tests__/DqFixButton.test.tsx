import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/app/dashboard/admin/master-lists/stores/BulkResolveDrift', () => ({
  ResolveDriftRowButton: ({ store }: { store: { name: string } }) => <button type="button">Resolve drift {store.name}</button>,
}))
vi.mock('../FixDqDialog', () => ({
  default: ({ canNotifySa, today, alreadyAsked }: { canNotifySa?: boolean; today?: string; alreadyAsked?: boolean }) =>
    <div role="dialog" data-can-notify-sa={String(canNotifySa)} data-already-asked={String(alreadyAsked)}>fix dialog today={today}</div>,
}))

import DqFixButton from '../DqFixButton'
import type { DqFix } from '@/lib/store-shifts/dq-fix-suggest'
import type { DriftingStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

const base = { key: 'd:day:hours_drift', detId: 'd', store: 'McDo Drift', shift: 'day' as const, alternatives: [], evidence: [], warnings: [], saNote: null }
const drift = { detachmentId: 'd', name: 'McDo Drift', shift: 'ds' } as unknown as DriftingStore

const driftFix: DqFix = { ...base, primary: { action: 'resolve_drift', label: 'Resolve hours mismatch', shift: 'day', section: 'master-lists' } }
const linkFix: DqFix = { ...base, key: 'd:day:other', primary: { action: 'open_link', label: 'Open the store page', shift: 'day', section: 'clients', href: '/dashboard/admin/clients/detachments/d' } }
const fillFix: DqFix = { ...base, key: 'd:day:idof_no_window',
  primary: { action: 'fill_window', label: 'Add day window 06:00–18:00', shift: 'day', section: 'master-lists', window: { start: '06:00', end: '18:00' } } }

const caps = (p: Partial<{ canEditMasterLists: boolean; canEditClients: boolean; canViewDetachments: boolean }> = {}) => ({
  canEditMasterLists: false, canEditClients: false, canViewDetachments: false, ...p,
})

describe('DqFixButton', () => {
  it('renders nothing without a fix', () => {
    const { container } = render(<DqFixButton fix={undefined} dayOnly={false} {...caps({ canEditMasterLists: true })} />)
    expect(container.innerHTML).toBe('')
  })

  it('renders nothing when the viewer can run none of the options', () => {
    const { container } = render(<DqFixButton fix={fillFix} dayOnly={false} {...caps({ canEditClients: true })} />)
    expect(container.innerHTML).toBe('')
  })

  it('a runnable fill_window shows the Fix button, named per store and shift', () => {
    render(<DqFixButton fix={fillFix} dayOnly={false} {...caps({ canEditMasterLists: true })} />)
    expect(screen.getByRole('button', { name: 'Fix McDo Drift day shift' })).toBeTruthy()
  })

  it('resolve_drift with the drifting store and master-lists edit renders the drift row button', () => {
    render(<DqFixButton fix={driftFix} drift={drift} dayOnly={false} {...caps({ canEditMasterLists: true })} />)
    expect(screen.getByRole('button', { name: 'Resolve drift McDo Drift' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Fix / })).toBeNull()
  })

  it('resolve_drift without the drifting store renders nothing', () => {
    const { container } = render(<DqFixButton fix={driftFix} dayOnly={false} {...caps({ canEditMasterLists: true })} />)
    expect(container.innerHTML).toBe('')
  })

  it('resolve_drift without master-lists edit renders nothing', () => {
    const { container } = render(<DqFixButton fix={driftFix} drift={drift} dayOnly={false} {...caps({ canEditClients: true, canViewDetachments: true })} />)
    expect(container.innerHTML).toBe('')
  })

  it('open_link with only the detachments VIEW right still shows the Fix button', () => {
    render(<DqFixButton fix={linkFix} dayOnly={false} {...caps({ canViewDetachments: true })} />)
    expect(screen.getByRole('button', { name: 'Fix McDo Drift day shift' })).toBeTruthy()
  })

  it('threads master-lists edit into the dialog as canNotifySa (Notify SA is a master-lists action)', async () => {
    const { unmount } = render(<DqFixButton fix={fillFix} dayOnly={false} {...caps({ canEditMasterLists: true })} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fix McDo Drift day shift' }))
    expect(screen.getByRole('dialog').getAttribute('data-can-notify-sa')).toBe('true')
    unmount()
    // open_link is runnable on the clients VIEW right alone — no master-lists edit, so no Notify SA.
    render(<DqFixButton fix={linkFix} dayOnly={false} {...caps({ canViewDetachments: true })} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fix McDo Drift day shift' }))
    expect(screen.getByRole('dialog').getAttribute('data-can-notify-sa')).toBe('false')
  })

  it('hands the server-supplied today to the dialog (End-date cap)', async () => {
    render(<DqFixButton fix={fillFix} dayOnly={false} today="2026-10-06" {...caps({ canEditMasterLists: true })} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fix McDo Drift day shift' }))
    expect(screen.getByRole('dialog').textContent).toBe('fix dialog today=2026-10-06')
  })

  it('hands the "already asked this week" flag to the dialog', async () => {
    render(<DqFixButton fix={fillFix} dayOnly={false} alreadyAsked {...caps({ canEditMasterLists: true })} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fix McDo Drift day shift' }))
    expect(screen.getByRole('dialog').getAttribute('data-already-asked')).toBe('true')
  })
})

// @vitest-environment jsdom
// After an uncertain save the recovery refresh re-sends the stored settings; the form must show them, not the edits that may not have been saved.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const mocks = vi.hoisted(() => ({ save: vi.fn(), refresh: vi.fn(async (opts?: { onRefreshed?: () => void }) => { opts?.onRefreshed?.(); return 'refreshed' }) }))
vi.mock('../actions', () => ({ saveAwolSettings: mocks.save }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => mocks.refresh, noteServerReached: () => false }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() } }))

import { SettingsForm } from '../SettingsForm'

const stored = {
  deploymentOfficerName: 'Ofc Synthetic', deploymentOfficerTitle: 'Officer', deploymentManagerName: 'Mgr Synthetic',
  deploymentManagerTitle: 'Manager', hrManagerName: 'Hr Synthetic', hrManagerTitle: 'HR', companyTin: '',
  postOfficeAddressee: 'PO', postageRateCents: 7700, dmcGatePolicy: 'strict' as const, batchReminderEnabled: true,
  batchReminderStartDay: 3, returnedAmberDays: 7, returnedRedDays: 14, mailedStaleDays: 30,
}

afterEach(() => { cleanup(); mocks.refresh.mockClear() })

describe('SettingsForm', () => {
  it('a rejected save re-reads, and the refreshed stored policy replaces the unsaved edit', async () => {
    // Without the re-sync the form kept "warn only" after the re-read said strict, and the toast told the officer to check those shown values.
    mocks.save.mockRejectedValue(new Error('network'))
    const { rerender } = render(<SettingsForm initial={stored} canEdit />)
    const strict = screen.getByRole('radio', { name: /Block confirming/ }) as HTMLInputElement
    const warn = screen.getByRole('radio', { name: /Warn, but allow/ }) as HTMLInputElement
    fireEvent.click(warn)
    expect(warn.checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled())
    rerender(<SettingsForm initial={{ ...stored }} canEdit />)
    expect(strict.checked).toBe(true)
    expect(warn.checked).toBe(false)
  })

  it('a background refresh with the same values keeps the unsaved edit', () => {
    // The dashboard heartbeat silently refreshes the route when the tab returns after a minute; it re-sends `initial` as a new object and used to wipe the name being typed.
    const { rerender } = render(<SettingsForm initial={stored} canEdit />)
    const name = screen.getByLabelText('Name', { selector: '#do-name' }) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'Edited Synthetic' } })
    rerender(<SettingsForm initial={{ ...stored }} canEdit />)
    expect(name.value).toBe('Edited Synthetic')
  })

  it('a re-read that only lands later (first attempt unreachable) still replaces the unsaved edit', async () => {
    // The helper's Retry / online listener refreshes after safeRefresh already returned 'unreachable'; the form used to drop its re-read flag at that return and kept the unsaved edit.
    mocks.save.mockRejectedValue(new Error('network'))
    let late: { onRefreshed?: () => void } | undefined
    mocks.refresh.mockImplementationOnce(async (opts?: { onRefreshed?: () => void }) => { late = opts; return 'unreachable' as never })
    const { rerender } = render(<SettingsForm initial={stored} canEdit />)
    const strict = screen.getByRole('radio', { name: /Block confirming/ }) as HTMLInputElement
    const warn = screen.getByRole('radio', { name: /Warn, but allow/ }) as HTMLInputElement
    fireEvent.click(warn)
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
    await waitFor(() => expect(late).toBeDefined())
    late!.onRefreshed!()
    rerender(<SettingsForm initial={{ ...stored }} canEdit />)
    expect(strict.checked).toBe(true)
    expect(warn.checked).toBe(false)
  })
})

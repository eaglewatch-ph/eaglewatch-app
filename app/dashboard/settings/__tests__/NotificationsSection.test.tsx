// app/dashboard/settings/__tests__/NotificationsSection.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

vi.mock('../actions', () => ({ saveNotificationPrefs: vi.fn() }))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
const toastError = vi.hoisted(() => vi.fn())
const toastDismiss = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError, dismiss: toastDismiss } }))

import { KIND_LABELS } from '@/lib/guard-requests/types'
import { kindsForAudience, kindsForLogin } from '@/lib/notifications/kind-audience'
import NotificationsSection from '../NotificationsSection'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { RefreshGate, holdRefresh } from './refreshGate'
import { SAVED_THEN_RELOADED_TEXT } from '../saveNotes'
import { saveNotificationPrefs } from '../actions'

// The recovery refresh probes /api/public/ping first (lib/ui/safe-refresh.ts): by default the server answers.
const fetchMock = vi.fn()
beforeEach(() => { fetchMock.mockResolvedValue({ ok: true, status: 204 }); vi.stubGlobal('fetch', fetchMock) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); refresh.mockReset(); fetchMock.mockReset(); toastError.mockClear(); toastDismiss.mockClear() })

const ui = (showOrgRulesLink: boolean) => (
  <NotificationsSection kinds={kindsForAudience(['admin', 'supervisor', 'sa', 'guard'])} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} ownerId="u1" showOrgRulesLink={showOrgRulesLink} />
)

describe('NotificationsSection org-rules link', () => {
  it('links to the organisation rules page when the flag is on', () => {
    render(ui(true))
    const link = screen.getByRole('link', { name: 'Notification rules (organisation)' })
    expect(link.getAttribute('href')).toBe('/dashboard/admin/notifications/settings')
    expect(screen.getByText(/who gets which alert/)).toBeTruthy()
  })

  it('shows nothing when the flag is off', () => {
    render(ui(false))
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.queryByText(/who gets which alert/)).toBeNull()
  })
})

describe('NotificationsSection SA payroll notice toggles', () => {
  const SA_ROWS = [
    ['sa_payroll.open_duty_nudge', 'SA payroll: a sound-off of yours has no matching Start or End'],
    ['sa_payroll.unsubmitted_nudge', 'SA payroll: reminder to submit your payroll form'],
    ['sa_payroll.correction_decided', 'SA payroll: your correction request was approved or declined'],
    ['sa_payroll.period_digest', 'SA payroll period digest (admins; the email and the in-app summary)'],
    ['sa_payroll.day_flagged', 'SA payroll: an admin flagged a day on your payroll'],
  ] as const

  it.each(SA_ROWS)('%s renders as a checked checkbox, not "Always on"', (_kind, label) => {
    render(ui(false))
    const row = screen.getByText(label).closest('label') as HTMLElement
    const box = within(row).getByRole('checkbox') as HTMLInputElement
    expect(box.checked).toBe(true)
    expect(within(row).queryByText('Always on')).toBeNull()
  })

  it('shows an opted-out kind unchecked', () => {
    render(
      <NotificationsSection
        kinds={kindsForAudience(['admin', 'supervisor', 'sa', 'guard'])}
        initialPrefs={{ 'sa_payroll.unsubmitted_nudge': false }}
        initialChannelEmail
        initialPhoneNumber={null}
        ownerId="u1" showOrgRulesLink={false}
      />,
    )
    const row = screen.getByText(SA_ROWS[1][1]).closest('label') as HTMLElement
    expect((within(row).getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  })

  it('unticking one and saving sends that key as false and nothing else (the others are left to the server)', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    render(ui(false))
    const row = screen.getByText(SA_ROWS[0][1]).closest('label') as HTMLElement
    fireEvent.click(within(row).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    const arg = vi.mocked(saveNotificationPrefs).mock.calls[0][1]
    expect(arg.prefs).toEqual({ 'sa_payroll.open_duty_nudge': false })
  })
})

describe('NotificationsSection sends only what changed in this tab', () => {
  const row = (label: string) => screen.getByText(label).closest('label') as HTMLElement
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
  const A = 'SA payroll: a sound-off of yours has no matching Start or End'
  const B = 'SA payroll: reminder to submit your payroll form'
  // The form is locked while a save is in flight: wait for it to settle before the next interaction.
  const settled = () => waitFor(() => expect((screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement).disabled).toBe(false))

  it('one switch toggled: only that kind is sent; the untouched email and phone are not sent at all', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    render(<NotificationsSection kinds={kindsForAudience(['sa'])} initialPrefs={{ 'sa_payroll.unsubmitted_nudge': false }} initialChannelEmail={false} initialPhoneNumber="0917" ownerId="u1" showOrgRulesLink={false} />)
    fireEvent.click(within(row(A)).getByRole('checkbox'))
    save()
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    const arg = vi.mocked(saveNotificationPrefs).mock.calls[0][1]
    expect(arg).toEqual({ prefs: { 'sa_payroll.open_duty_nudge': false } })
    expect(arg).not.toHaveProperty('channelEmail')
    expect(arg).not.toHaveProperty('phoneNumber')
  })

  it('toggling a switch and then back sends nothing for it', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    render(ui(false))
    fireEvent.click(within(row(A)).getByRole('checkbox'))
    fireEvent.click(within(row(A)).getByRole('checkbox'))
    save()
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    expect(vi.mocked(saveNotificationPrefs).mock.calls[0][1]).toEqual({ prefs: {} })
  })

  it('a changed email box and a changed phone are sent, trimmed, and a cleared phone is sent as null', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    render(<NotificationsSection kinds={kindsForAudience(['sa'])} initialPrefs={{}} initialChannelEmail initialPhoneNumber="0917" ownerId="u1" showOrgRulesLink={false} />)
    fireEvent.click(within(screen.getByText('Email').closest('label') as HTMLElement).getByRole('checkbox'))
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '  ' } })
    save()
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    expect(vi.mocked(saveNotificationPrefs).mock.calls[0][1]).toEqual({ prefs: {}, channelEmail: false, phoneNumber: null })
  })

  it('after a successful save the saved values are the new baseline: a second toggle sends only the second kind', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    render(ui(false))
    fireEvent.click(within(row(A)).getByRole('checkbox'))
    save()
    await screen.findByText('Saved.')
    await settled()
    fireEvent.click(within(row(B)).getByRole('checkbox'))
    save()
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(2))
    expect(vi.mocked(saveNotificationPrefs).mock.calls[1][1]).toEqual({ prefs: { 'sa_payroll.unsubmitted_nudge': false } })
  })

  it('a FAILED save keeps the old baseline: the retry still sends the change', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValueOnce({ ok: false, error: 'Could not save — check your connection and try again.' })
    vi.mocked(saveNotificationPrefs).mockResolvedValueOnce({ ok: true })
    render(ui(false))
    fireEvent.click(within(row(A)).getByRole('checkbox'))
    save()
    await screen.findByText('Could not save — check your connection and try again.')
    // The error text can paint before the transition settles (the button is still disabled and labelled "Checking…"): wait for the button to settle before retrying.
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement).disabled).toBe(false))
    save()
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(2))
    expect(vi.mocked(saveNotificationPrefs).mock.calls[1][1]).toEqual({ prefs: { 'sa_payroll.open_duty_nudge': false } })
  })
})

describe('NotificationsSection save failures', () => {
  it('a rejected save shows fixed text, leaves a breadcrumb and refreshes once', async () => {
    vi.mocked(saveNotificationPrefs).mockRejectedValueOnce(new Error('fetch failed: secret detail'))
    render(ui(false))
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await screen.findByText('Save failed — check your connection and try again.')
    expect(screen.queryByText(/secret detail/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'settings:notifications:save')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastError).not.toHaveBeenCalled()
  })

  it('a rejected save while the server is unreachable keeps the edit, does not refresh (no hard reload), shows the connection-lost toast and unlocks the form', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    vi.mocked(saveNotificationPrefs).mockRejectedValueOnce(new Error('fetch failed: secret detail'))
    render(ui(false))
    const box = screen.getByLabelText('Phone number') as HTMLInputElement
    fireEvent.change(box, { target: { value: '+639171234567' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0][0]).toBe(UNSAVED_EDITS_TOAST_TEXT)
    expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy()
    expect(screen.queryByText(/secret detail/)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement).disabled).toBe(false))
    expect(box.disabled).toBe(false)
    expect(box.value).toBe('+639171234567')
  })

  it('unreachable rejection -> toast, then a successful re-Save dismisses the toast and drops the online retry', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    vi.mocked(saveNotificationPrefs).mockRejectedValueOnce(new Error('boom'))
    vi.mocked(saveNotificationPrefs).mockResolvedValueOnce({ ok: true })
    render(ui(false))
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+639171234567' } })
    const saveBtn = () => screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement
    fireEvent.click(saveBtn())
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
    toastDismiss.mockClear()
    fireEvent.click(saveBtn())
    await waitFor(() => expect(screen.getByText(SAVED_THEN_RELOADED_TEXT)).toBeTruthy()) // a refresh was owed: not a plain "Saved." (#1966)
    expect(screen.queryByText('Saved.')).toBeNull()
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    window.dispatchEvent(new Event('online'))
    await new Promise((r) => setTimeout(r, 0))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a re-Save that comes back with a returned error runs the owed recovery refresh once and dismisses the toast (the server answered)', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    vi.mocked(saveNotificationPrefs).mockRejectedValueOnce(new Error('boom'))
    vi.mocked(saveNotificationPrefs).mockResolvedValueOnce({ ok: false, error: 'Not allowed' })
    render(ui(false))
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+639171234567' } })
    const saveBtn = () => screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement
    fireEvent.click(saveBtn())
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
    toastDismiss.mockClear()
    fetchMock.mockResolvedValue({ ok: true, status: 204 }) // the server is back: it just answered
    fireEvent.click(saveBtn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    expect(screen.getByText('Not allowed')).toBeTruthy()
    expect(toastError).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('online'))
    await new Promise((r) => setTimeout(r, 0))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('owed refresh + an ok Save that sends nothing: the toast and retry go, no extra refresh (the action revalidates the page)', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    vi.mocked(saveNotificationPrefs).mockRejectedValueOnce(new Error('boom'))
    vi.mocked(saveNotificationPrefs).mockResolvedValueOnce({ ok: true })
    render(ui(false))
    const phone = screen.getByLabelText('Phone number') as HTMLInputElement
    const saveBtn = () => screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement
    fireEvent.change(phone, { target: { value: '+639171234567' } })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
    fireEvent.change(phone, { target: { value: '' } }) // back to the stale baseline
    toastDismiss.mockClear()
    fireEvent.click(saveBtn())
    await waitFor(() => expect(screen.getByText(SAVED_THEN_RELOADED_TEXT)).toBeTruthy()) // a refresh was owed: not a plain "Saved." (#1966)
    expect(screen.queryByText('Saved.')).toBeNull()
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('#1966: a lost-but-committed phone number, then a revert to the stale baseline and Save: the cleared box fills back from the server and says so, never a plain "Saved."', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    vi.mocked(saveNotificationPrefs).mockRejectedValueOnce(new Error('boom')) // the response is lost, but the server committed the number
    vi.mocked(saveNotificationPrefs).mockResolvedValueOnce({ ok: true })
    const element = (phone: string | null) => (
      <NotificationsSection kinds={kindsForAudience(['admin', 'supervisor', 'sa', 'guard'])} initialPrefs={{}} initialChannelEmail initialPhoneNumber={phone} ownerId="u1" showOrgRulesLink={false} />
    )
    const { rerender } = render(element(null))
    const phone = screen.getByLabelText('Phone number') as HTMLInputElement
    const saveBtn = () => screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement
    fireEvent.change(phone, { target: { value: '+639171234567' } })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1)) // refresh owed
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
    fireEvent.change(phone, { target: { value: '' } }) // equal to the stale baseline
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(screen.getByText(SAVED_THEN_RELOADED_TEXT)).toBeTruthy())
    expect(screen.queryByText('Saved.')).toBeNull()
    rerender(element('+639171234567')) // the ok result revalidated: the server holds the committed number
    expect((screen.getByLabelText('Phone number') as HTMLInputElement).value).toBe('+639171234567')
    expect(screen.getByText(SAVED_THEN_RELOADED_TEXT)).toBeTruthy()
  })

  it('nothing owed + a returned error: no extra refresh', async () => {
    vi.mocked(saveNotificationPrefs).mockResolvedValueOnce({ ok: false, error: 'Not allowed' })
    render(ui(false))
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+639171234567' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(screen.getByText('Not allowed')).toBeTruthy())
    expect(refresh).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('NotificationsSection offline bar', () => {
  it('a rejected save while the browser is offline keeps the edit and shows no toast (the offline bar owns it)', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    vi.mocked(saveNotificationPrefs).mockRejectedValueOnce(new Error('boom'))
    render(ui(false))
    const box = screen.getByLabelText('Phone number') as HTMLInputElement
    fireEvent.change(box, { target: { value: '+639171234567' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy())
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement).disabled).toBe(false))
    expect(toastError).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(box.value).toBe('+639171234567')
  })
})

describe('NotificationsSection when the stored choices could not be read (#1876)', () => {
  const failed = (showOrgRulesLink = false) => (
    <NotificationsSection kinds={kindsForAudience(['admin', 'sa'])} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} ownerId="u1" showOrgRulesLink={showOrgRulesLink} prefsLoadFailed />
  )

  it('shows an alert instead of the switches, the email/phone form and the Save button', () => {
    render(failed())
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load your notification settings.")
    expect(screen.getByRole('alert').textContent).toMatch(/nothing was changed/i)
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByLabelText('Phone number')).toBeNull()
    expect(screen.queryByRole('button', { name: /Save notification settings/ })).toBeNull()
  })

  it('Reload refreshes the route', async () => {
    refresh.mockClear()
    render(failed())
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('keeps the organisation rules link', () => {
    render(failed(true))
    expect(screen.getByRole('link', { name: 'Notification rules (organisation)' })).toBeTruthy()
  })

  it('after a refresh turns a failed read into a good one, shows the stored values and does not send the failed read defaults', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    const kinds = kindsForAudience(['sa'])
    const { rerender } = render(
      <NotificationsSection kinds={kinds} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} ownerId="u1" showOrgRulesLink={false} prefsLoadFailed />,
    )
    rerender(
      <NotificationsSection
        kinds={kinds}
        initialPrefs={{ 'sa_payroll.unsubmitted_nudge': false }}
        initialChannelEmail={false}
        initialPhoneNumber="+63 917 123 4567"
        ownerId="u1" showOrgRulesLink={false}
        prefsLoadFailed={false}
      />,
    )
    const row = screen.getByText('SA payroll: reminder to submit your payroll form').closest('label') as HTMLElement
    expect((within(row).getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
    const emailRow = screen.getByText('Email').closest('label') as HTMLElement
    expect((within(emailRow).getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText('Phone number') as HTMLInputElement).value).toBe('+63 917 123 4567')

    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    const arg = vi.mocked(saveNotificationPrefs).mock.calls[0][1]
    // The stored values are the baseline, so an untouched form sends nothing: not the failed read's defaults (all ON / email ON / empty phone).
    expect(arg).toEqual({ prefs: {} })
  })

  it('a failed read AFTER the form mounted (a background focus refresh) keeps the form and the unsaved draft, with no alert', () => {
    const kinds = kindsForAudience(['sa'])
    const props = { kinds, ownerId: 'u1', showOrgRulesLink: false }
    const { rerender } = render(<NotificationsSection {...props} initialPrefs={{}} initialChannelEmail initialPhoneNumber="0900 000 0001" />)
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '0900 000 0002' } }) // the draft
    rerender(<NotificationsSection {...props} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} prefsLoadFailed />)
    expect(screen.queryByRole('alert')).toBeNull()
    expect((screen.getByLabelText('Phone number') as HTMLInputElement).value).toBe('0900 000 0002')
    expect(screen.getByRole('button', { name: 'Save notification settings' })).toBeTruthy()
  })

  it('renders the switches and Save, and no alert, when the read worked', () => {
    render(ui(false))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getAllByRole('checkbox').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Save notification settings' })).toBeTruthy()
  })
})

describe('NotificationsSection audience', () => {
  it('an SA sees the SA payroll nudges and not the admin digest or supervisor notices', () => {
    render(<NotificationsSection kinds={kindsForAudience(['sa'])} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} ownerId="u1" showOrgRulesLink={false} />)
    expect(screen.getByText('SA payroll: reminder to submit your payroll form')).toBeTruthy()
    expect(screen.queryByText('SA payroll period digest (admins; the email and the in-app summary)')).toBeNull()
    expect(screen.queryByText(KIND_LABELS['dar.late_submission'])).toBeNull()
  })

  it('an admin sees the period digest and not the SA nudges', () => {
    render(<NotificationsSection kinds={kindsForAudience(['admin'])} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} ownerId="u1" showOrgRulesLink={false} />)
    expect(screen.getByText('SA payroll period digest (admins; the email and the in-app summary)')).toBeTruthy()
    expect(screen.queryByText('SA payroll: reminder to submit your payroll form')).toBeNull()
  })

  it('lists exactly the kinds it is given: the weekly digest switches appear only when kindsForLogin passes them', () => {
    const roles = ['admin', 'super_admin']
    render(<NotificationsSection kinds={kindsForLogin({ roles, managerClassifications: [], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} ownerId="u1" showOrgRulesLink={false} />)
    expect(screen.getByText(KIND_LABELS['deployment_stats.weekly_digest'])).toBeTruthy()
    expect(screen.queryByText(KIND_LABELS['deployment_stats.weekly_digest_department'])).toBeNull()
    cleanup()
    render(<NotificationsSection kinds={kindsForLogin({ roles: ['admin'], managerClassifications: [], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} ownerId="u1" showOrgRulesLink={false} />)
    expect(screen.queryByText(KIND_LABELS['deployment_stats.weekly_digest'])).toBeNull()
    expect(screen.queryByText(KIND_LABELS['deployment_stats.weekly_digest_department'])).toBeNull()
  })

  it('Save sends only keys inside the audience', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    render(<NotificationsSection kinds={kindsForAudience(['sa'])} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} ownerId="u1" showOrgRulesLink={false} />)
    for (const box of screen.getAllByRole('checkbox')) if (box !== within(screen.getByText('Email').closest('label') as HTMLElement).getByRole('checkbox')) fireEvent.click(box)
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    const sent = Object.keys(vi.mocked(saveNotificationPrefs).mock.calls[0][1].prefs ?? {})
    expect(sent.length).toBeGreaterThan(0)
    const allowed = new Set<string>(kindsForAudience(['sa']))
    for (const k of sent) expect(allowed.has(k), k).toBe(true)
  })
})

describe('NotificationsSection adopts fresh server props (#1912)', () => {
  const kinds = kindsForAudience(['sa'])
  const A = 'SA payroll: a sound-off of yours has no matching Start or End'
  const B = 'SA payroll: reminder to submit your payroll form'
  const form = (over: { prefs?: Record<string, boolean>; email?: boolean; phone?: string | null } = {}) => (
    <NotificationsSection kinds={kinds} initialPrefs={over.prefs ?? {}} initialChannelEmail={over.email ?? true} initialPhoneNumber={over.phone ?? null} ownerId="u1" showOrgRulesLink={false} />
  )
  const box = (label: string) => within(screen.getByText(label).closest('label') as HTMLElement).getByRole('checkbox') as HTMLInputElement
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
  const lastSent = () => vi.mocked(saveNotificationPrefs).mock.calls.at(-1)![1]
  // The form is locked while a save is in flight: wait for it to settle before the next interaction.
  const settled = () => waitFor(() => expect((screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement).disabled).toBe(false))
  /** Save and every input of the form are disabled. */
  const controlsDisabled = () => {
    const off = [...screen.getAllByRole('checkbox'), screen.getByLabelText('Phone number'), screen.getByRole('button', { name: /^(Save notification settings|Saving…|Checking…)$/ })]
      .map((el) => (el as HTMLInputElement).disabled)
    if (off.some(Boolean) && !off.every(Boolean)) throw new Error('controls disagree: ' + off.join())
    return off.every(Boolean)
  }

  it('an untouched email switch adopts the new server value, and the next save does not send it', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    const { rerender } = render(form())
    fireEvent.click(box(A))
    // Another tab turned Email OFF.
    rerender(form({ email: false }))
    expect(box('Email').checked).toBe(false)
    expect(box(A).checked).toBe(false) // the edit survives
    save()
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    expect(lastSent()).toEqual({ prefs: { 'sa_payroll.open_duty_nudge': false } })
    // Pushing Email back ON now differs from the baseline, so one click sends it.
    await screen.findByText('Saved.')
    await settled()
    fireEvent.click(box('Email'))
    save()
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(2))
    expect(lastSent()).toEqual({ prefs: {}, channelEmail: true })
  })

  it('untouched kinds and phone adopt the new server values', () => {
    const { rerender } = render(form({ phone: '0917' }))
    rerender(form({ prefs: { 'sa_payroll.unsubmitted_nudge': false }, phone: '0999' }))
    expect(box(B).checked).toBe(false)
    expect((screen.getByLabelText('Phone number') as HTMLInputElement).value).toBe('0999')
  })

  it('an edited kind is kept, and the baseline moves to the server value so the next save diffs against it', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    const { rerender } = render(form())
    fireEvent.click(box(A)) // edited: ON -> OFF
    rerender(form({ prefs: { 'sa_payroll.open_duty_nudge': false } })) // the server now holds OFF too
    expect(box(A).checked).toBe(false)
    save()
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    expect(lastSent()).toEqual({ prefs: {} }) // already what the server holds
  })

  it('a half-typed phone survives a props refresh', () => {
    const { rerender } = render(form({ phone: '0917' }))
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+63 9' } })
    rerender(form({ phone: '0917', email: false }))
    expect((screen.getByLabelText('Phone number') as HTMLInputElement).value).toBe('+63 9')
    expect(box('Email').checked).toBe(false)
  })

  it('a trailing space typed in the phone box survives a refresh that changes another field (server phone unchanged)', () => {
    const { rerender } = render(form({ phone: '0917' }))
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '0917 ' } })
    rerender(form({ phone: '0917', email: false }))
    expect((screen.getByLabelText('Phone number') as HTMLInputElement).value).toBe('0917 ')
    expect(box('Email').checked).toBe(false)
  })

  it('every input and Save are disabled while a save is in flight, and enabled again once it resolves', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    let resolve!: (v: { ok: boolean }) => void
    vi.mocked(saveNotificationPrefs).mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    render(form({ phone: '0917' }))
    expect(controlsDisabled()).toBe(false)
    fireEvent.click(box(A))
    save()
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    expect(controlsDisabled()).toBe(true)
    resolve({ ok: true })
    await screen.findByText('Saved.')
    await settled()
    expect(controlsDisabled()).toBe(false)
  })

  describe.each([
    ['props arrive before the save resolves', true],
    ['props arrive after the save resolves', false],
  ])('%s', (_name, propsFirst) => {
    it('the baseline becomes the sent values for sent fields and the latest server values for the others', async () => {
      vi.mocked(saveNotificationPrefs).mockClear()
      let resolve!: (v: { ok: boolean }) => void
      vi.mocked(saveNotificationPrefs).mockImplementationOnce(() => new Promise((r) => { resolve = r }))
      vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
      const { rerender } = render(form())
      fireEvent.click(box(A))
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
      const fresh = form({ prefs: { 'sa_payroll.open_duty_nudge': false }, email: false })
      if (propsFirst) { rerender(fresh); resolve({ ok: true }) } else { resolve({ ok: true }); await screen.findByText('Saved.'); rerender(fresh) }
      await screen.findByText('Saved.')
      await settled()
      expect(box('Email').checked).toBe(false)
      expect(box(A).checked).toBe(false)
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(2))
      // Email (not sent) must not revert to the click-time ON baseline: nothing differs, nothing is sent.
      expect(lastSent()).toEqual({ prefs: {} })
      await settled()
      fireEvent.click(box('Email'))
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(3))
      expect(lastSent()).toEqual({ prefs: {}, channelEmail: true })
    })
  })

  describe('a save that is rejected (the response is lost)', () => {
    const FAILED = 'Save failed — check your connection and try again.'
    const cases: Array<{ field: string; start: Parameters<typeof form>[0]; edit: () => void; reedit: () => void; committed: Parameters<typeof form>[0]; kept: () => void; next: object; again: object }> = [
      {
        field: 'kind',
        start: {},
        edit: () => fireEvent.click(box(A)),
        reedit: () => fireEvent.click(box(A)),
        committed: { prefs: { 'sa_payroll.open_duty_nudge': false } },
        kept: () => expect(box(A).checked).toBe(true),
        next: { prefs: { 'sa_payroll.open_duty_nudge': true } },
        again: { prefs: { 'sa_payroll.open_duty_nudge': false } },
      },
      {
        field: 'email',
        start: { email: true },
        edit: () => fireEvent.click(box('Email')),
        reedit: () => fireEvent.click(box('Email')),
        committed: { email: false },
        kept: () => expect(box('Email').checked).toBe(true),
        next: { prefs: {}, channelEmail: true },
        again: { prefs: {}, channelEmail: false },
      },
      {
        field: 'phone',
        start: { phone: '0917' },
        edit: () => fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '0999' } }),
        reedit: () => fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '0917' } }),
        committed: { phone: '0999' },
        kept: () => expect((screen.getByLabelText('Phone number') as HTMLInputElement).value).toBe('0917'),
        next: { prefs: {}, phoneNumber: '0917' },
        again: { prefs: {}, phoneNumber: '0999' },
      },
    ]

    // The page: its props change inside the refresh's transition, as they do in the app.
    let setFresh!: (o: Parameters<typeof form>[0]) => void
    let startOver: Parameters<typeof form>[0] = {}
    function Fresh() {
      const [over, set] = useState<Parameters<typeof form>[0]>({})
      setFresh = set
      return <>{form({ ...startOver, ...over })}<RefreshGate /></>
    }
    it.each(cases)('$field: stays locked until the recovery refresh settles; the committed value arrives, the baseline moves and a later save sends only a new edit (#1936, R3-F1)', async ({ start, edit, reedit, committed, kept, next }) => {
      vi.mocked(saveNotificationPrefs).mockClear()
      let reject!: (e: Error) => void
      vi.mocked(saveNotificationPrefs).mockImplementationOnce(() => new Promise((_r, j) => { reject = j }))
      vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
      const release = holdRefresh(refresh, () => setFresh(committed))
      startOver = start
      render(<Fresh />)
      edit()
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
      expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled() // a normal in-flight save still reads "Saving…"
      reject(new Error('lost'))
      await screen.findByText(FAILED)
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      // The refresh is still in flight: nothing can be edited and Save cannot be clicked, so a retry cannot diff against the old baseline.
      expect(controlsDisabled()).toBe(true)
      expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled() // not "Saving…" next to the failure text
      fireEvent.click(screen.getByRole('button', { name: 'Checking…' }))
      expect(saveNotificationPrefs).toHaveBeenCalledTimes(1)
      release() // the refresh settles and delivers what the server committed
      await settled()
      expect(controlsDisabled()).toBe(false)
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(2))
      expect(lastSent()).toEqual({ prefs: {} }) // the server already has it: nothing to send for the field
      await settled()
      reedit() // back to the pre-save value
      kept()
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(3))
      expect(lastSent()).toEqual(next)
    })

    it.each(cases)('$field: the server committed it and the props landed before the rejection: an external change afterwards is adopted, not overwritten (R3-B1)', async ({ start, edit, committed }) => {
      vi.mocked(saveNotificationPrefs).mockClear()
      let reject!: (e: Error) => void
      vi.mocked(saveNotificationPrefs).mockImplementationOnce(() => new Promise((_r, j) => { reject = j }))
      vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
      const { rerender } = render(<>{form(start)}<RefreshGate /></>)
      edit()
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
      rerender(<>{form({ ...start, ...committed })}<RefreshGate /></>) // props first ...
      reject(new Error('lost')) // ... then the rejection and its (identical) refresh
      await screen.findByText(FAILED)
      await settled()
      // Another tab then puts the field back: the untouched field adopts it instead of keeping the stale sent value.
      rerender(<>{form(start)}<RefreshGate /></>)
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(2))
      expect(lastSent()).toEqual({ prefs: {} }) // a stale shield would have kept the sent value and written it over the other tab's change
    })

    it.each(cases)('$field: nothing committed (props unchanged): after the refresh settles the next save sends the edit again', async ({ start, edit, again }) => {
      vi.mocked(saveNotificationPrefs).mockClear()
      let reject!: (e: Error) => void
      vi.mocked(saveNotificationPrefs).mockImplementationOnce(() => new Promise((_r, j) => { reject = j }))
      vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
      const release = holdRefresh(refresh)
      render(<>{form(start)}<RefreshGate /></>)
      edit()
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
      reject(new Error('lost'))
      await screen.findByText(FAILED)
      expect(controlsDisabled()).toBe(true)
      release()
      await settled()
      save()
      await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(2))
      expect(lastSent()).toEqual(again)
    })
  })
})

describe('NotificationsSection while viewing as someone else', () => {
  const kinds = kindsForAudience(['sa'])
  it('shows one notice and disables Save (nothing is sent)', () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    render(<NotificationsSection ownerId="u1" viewingAs kinds={kinds} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} showOrgRulesLink={false} />)
    expect(screen.getByRole('status').textContent).toBe("You're viewing as someone else — changes here aren't saved.")
    const btn = screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    fireEvent.click(btn)
    expect(saveNotificationPrefs).not.toHaveBeenCalled()
  })

  it('shows no notice and an enabled Save otherwise', () => {
    render(<NotificationsSection ownerId="u1" kinds={kinds} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} showOrgRulesLink={false} />)
    expect(screen.queryByRole('status')).toBeNull()
    expect((screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('names the owner the form was mounted for in the save', async () => {
    vi.mocked(saveNotificationPrefs).mockClear()
    vi.mocked(saveNotificationPrefs).mockResolvedValue({ ok: true })
    render(<NotificationsSection ownerId="owner-7" kinds={kinds} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} showOrgRulesLink={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(saveNotificationPrefs).toHaveBeenCalledTimes(1))
    expect(vi.mocked(saveNotificationPrefs).mock.calls[0][0]).toBe('owner-7')
  })

  it('when the server still refuses (stale flag) the guard text shows in the error line', async () => {
    vi.mocked(saveNotificationPrefs).mockResolvedValueOnce({ ok: false, error: 'Not saved while viewing as someone else' })
    render(<NotificationsSection ownerId="u1" kinds={kinds} initialPrefs={{}} initialChannelEmail initialPhoneNumber={null} showOrgRulesLink={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await screen.findByText('Not saved while viewing as someone else')
  })
})

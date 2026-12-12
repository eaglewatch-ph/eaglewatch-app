import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const addClient = vi.fn()
const updateClient = vi.fn()
vi.mock('../actions', () => ({
  addClient: (...a: unknown[]) => addClient(...a),
  updateClient: (...a: unknown[]) => updateClient(...a),
  deleteClient: vi.fn(),
}))
vi.mock('../group-actions', () => ({ createClientGroup: vi.fn() }))
const downloadCSV = vi.fn()
vi.mock('@/lib/dashboard/csv-export', async (orig) => ({
  ...(await orig<typeof import('@/lib/dashboard/csv-export')>()),
  downloadCSV: (...a: unknown[]) => downloadCSV(...a),
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => '/dashboard/admin/clients/companies',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/components/clients/ClientLogo', () => ({ default: () => null }))
vi.mock('@/components/clients/ClientLogoUpload', () => ({ default: () => null }))
vi.mock('@/components/screening/ScreeningCriteriaFields', () => ({ ScreeningCriteriaFields: () => null }))
vi.mock('../ClientCadenceRollup', () => ({ default: () => null }))
vi.mock('../ClientExperienceStockPanel', () => ({ default: () => null }))
vi.mock('../ClientExitTimingPanel', () => ({ default: () => null }))

import ClientsTable from '../ClientsTable'
import { companiesCsvColumns } from '@/lib/clients/companies-view'
import { CLIENT_NUMBER_ERROR, CLIENT_SAVED_CRITERIA_FAILED } from '@/lib/clients/client-identity'

const mk = (id: string, name: string, client_number: number | null, client_group_id: string | null = null) => ({
  id, name, created_at: '2026-01-01T00:00:00Z', is_dmc_enabled: false, signature_mode: 'paper', logo_url: null,
  logo_public: false, partner_since: null, sectors: [], client_email_recipients: null, client_email_cc: null,
  client_email_bcc: null, ddo_email_paused: false, ddo_auto_email_enabled: false, ddo_email_day: null,
  client_number, client_group_id,
})
const GROUPS = [{ id: 'g1', name: 'Ayala Properties' }, { id: 'g2', name: 'SM Group' }]
// Name order, as page.tsx loads them.
const ALVEO = mk('a', 'Alveo Land Corp.', 131, 'g1')
const OMEGA = mk('o', 'Omega Healthcare', 53)
const ZETA = mk('z', 'Zeta Holdings', null, 'g1')
const ROWS = [ALVEO, OMEGA, ZETA]

const renderTable = (props: Partial<React.ComponentProps<typeof ClientsTable>> = {}) =>
  render(<ClientsTable initialData={ROWS as never} groups={GROUPS} {...props} />)
const rowFor = (name: string) =>
  Array.from(document.querySelectorAll('tbody tr')).find((r) => r.textContent?.includes(name)) as HTMLElement | undefined
const names = () => Array.from(document.querySelectorAll('tbody tr')).map((r) => r.querySelector('td')?.textContent ?? '')
const openEdit = (name: string) => fireEvent.click(within(rowFor(name)!).getByRole('button', { name: 'Edit' }))
const saveForm = () => screen.getByRole('button', { name: 'Save' }).closest('form')!

beforeEach(() => {
  updateClient.mockResolvedValue({ ok: true })
  window.history.replaceState(null, '', '/')
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('Companies list: Client ID and Group', () => {
  it('shows the Client ID and Group columns, with em dashes where blank', () => {
    renderTable()
    const alveo = within(rowFor('Alveo Land Corp.')!).getAllByRole('cell')
    expect(alveo[1]).toHaveTextContent('131')
    expect(alveo[2]).toHaveTextContent('Ayala Properties')
    const omega = within(rowFor('Omega Healthcare')!).getAllByRole('cell')
    expect(omega[1]).toHaveTextContent('53')
    expect(omega[2]).toHaveTextContent('—')
    expect(within(rowFor('Zeta Holdings')!).getAllByRole('cell')[1]).toHaveTextContent('—')
  })

  it('search: digits find the Client ID, text finds the group members', () => {
    renderTable()
    const search = screen.getByRole('searchbox', { name: 'Search companies' })
    fireEvent.change(search, { target: { value: '53' } })
    expect(names()).toEqual(['Omega Healthcare'])
    fireEvent.change(search, { target: { value: 'ayala' } })
    expect(names()).toEqual(['Alveo Land Corp.', 'Zeta Holdings'])
    fireEvent.change(search, { target: { value: 'nothing-like-this' } })
    expect(screen.getByText('No companies match.')).toBeInTheDocument()
  })

  it('the group select filters and mirrors ?group= with replaceState', () => {
    renderTable()
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by group' }), { target: { value: 'g1' } })
    expect(names()).toEqual(['Alveo Land Corp.', 'Zeta Holdings'])
    expect(window.location.search).toBe('?group=g1')
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by group' }), { target: { value: 'none' } })
    expect(names()).toEqual(['Omega Healthcare'])
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by group' }), { target: { value: '' } })
    expect(window.location.search).toBe('')
  })

  it('mounting with ?group=g1 seeds the filter; an unknown group id is ignored and stripped', () => {
    window.history.replaceState(null, '', '/?group=g1')
    renderTable()
    expect(names()).toEqual(['Alveo Land Corp.', 'Zeta Holdings'])
    expect(screen.getByRole('combobox', { name: 'Filter by group' })).toHaveValue('g1')
    cleanup()
    window.history.replaceState(null, '', '/?group=nope')
    renderTable()
    expect(names()).toHaveLength(3)
    expect(window.location.search).toBe('')
  })

  it('the "No Client ID: N" chip filters, toggles off again, and is hidden when everyone has an ID', () => {
    renderTable()
    const chip = screen.getByRole('button', { name: 'No Client ID: 1' })
    expect(chip).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(chip)
    expect(chip).toHaveAttribute('aria-pressed', 'true')
    expect(names()).toEqual(['Zeta Holdings'])
    fireEvent.click(chip)
    expect(names()).toHaveLength(3)
    cleanup()
    renderTable({ initialData: [ALVEO, OMEGA] as never })
    expect(screen.queryByRole('button', { name: /No Client ID/ })).toBeNull()
  })

  it('mounting with ?missing=1 turns the chip on (the digest link); toggling it off removes the param', () => {
    window.history.replaceState(null, '', '/?missing=1&group=g1')
    renderTable()
    const chip = screen.getByRole('button', { name: 'No Client ID: 1' })
    expect(chip).toHaveAttribute('aria-pressed', 'true')
    expect(names()).toEqual(['Zeta Holdings'])
    expect(window.location.search).toBe('?missing=1&group=g1')
    fireEvent.click(chip)
    expect(names()).toEqual(['Alveo Land Corp.', 'Zeta Holdings'])
    expect(window.location.search).toBe('?group=g1')
    fireEvent.click(chip)
    expect(window.location.search).toBe('?group=g1&missing=1')
    cleanup()
    window.history.replaceState(null, '', '/?missing=0')
    renderTable()
    expect(names()).toHaveLength(3)
    expect(screen.getByRole('button', { name: 'No Client ID: 1' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('the chip stays while its filter is on, even after the last company gets an ID, so it can be turned off', () => {
    const view = renderTable()
    fireEvent.click(screen.getByRole('button', { name: 'No Client ID: 1' }))
    view.rerender(<ClientsTable initialData={[ALVEO, OMEGA, { ...ZETA, client_number: 7 }] as never} groups={GROUPS} />)
    const chip = screen.getByRole('button', { name: 'No Client ID: 0' })
    expect(chip).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('No companies match.')).toBeInTheDocument()
    fireEvent.click(chip)
    expect(names()).toHaveLength(3)
    expect(screen.queryByRole('button', { name: /No Client ID/ })).toBeNull()
  })

  it('sorting by Client ID puts 53, 131 and then the blank last', () => {
    renderTable()
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort companies' }), { target: { value: 'client_number' } })
    expect(names()).toEqual(['Omega Healthcare', 'Alveo Land Corp.', 'Zeta Holdings'])
  })

  it('Download CSV hands the visible rows (with group name and detachment count) and the CSV columns to downloadCSV', () => {
    renderTable({ detachmentCounts: { a: 4 } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by group' }), { target: { value: 'g1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }))
    expect(downloadCSV).toHaveBeenCalledTimes(1)
    const [filename, rows, columns] = downloadCSV.mock.calls[0] as [string, Record<string, unknown>[], unknown]
    expect(filename).toMatch(/^companies-\d{4}-\d{2}-\d{2}\.csv$/)
    expect(rows.map((r) => [r.name, r.group_name, r.detachments])).toEqual([['Alveo Land Corp.', 'Ayala Properties', 4], ['Zeta Holdings', 'Ayala Properties', 0]])
    expect(columns).toBe(companiesCsvColumns)
  })

  it('Download CSV is disabled, with the reason, when the detachment counts could not be loaded', () => {
    renderTable({ detachmentCountsUnavailable: true })
    const btn = screen.getByRole('button', { name: 'Download CSV' })
    expect(btn).toBeDisabled()
    expect(btn).toHaveAttribute('title', 'Detachment counts could not be loaded. Reload to export.')
  })
})

describe('Companies edit and add forms: Client ID and group', () => {
  it('the edit form submits the Client ID, group and both seeds with the opened values', async () => {
    renderTable()
    openEdit('Alveo Land Corp.')
    fireEvent.submit(saveForm())
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
    const fd = updateClient.mock.calls[0][1] as FormData
    expect(updateClient.mock.calls[0][0]).toBe('a')
    expect(fd.get('client_number')).toBe('131')
    expect(fd.get('client_group_id')).toBe('g1')
    expect(fd.get('client_number_seed')).toBe('131')
    expect(fd.get('client_group_id_seed')).toBe('g1')
  })

  it('a company with no ID or group submits blanks for all four', async () => {
    renderTable({ initialData: [ZETA, OMEGA] as never })
    openEdit('Omega Healthcare')
    fireEvent.submit(saveForm())
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
    const fd = updateClient.mock.calls[0][1] as FormData
    expect(fd.get('client_group_id')).toBe('')
    expect(fd.get('client_group_id_seed')).toBe('')
    expect(fd.get('client_number_seed')).toBe('53')
    cleanup()
    renderTable({ initialData: [ZETA] as never })
    openEdit('Zeta Holdings')
    fireEvent.submit(saveForm())
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(2))
    const fd2 = updateClient.mock.calls[1][1] as FormData
    expect(fd2.get('client_number')).toBe('')
    expect(fd2.get('client_number_seed')).toBe('')
  })

  it('the seeds stay at the values the form opened with when fresh data arrives mid-edit (stale-form guard)', async () => {
    const view = renderTable()
    openEdit('Omega Healthcare')
    // An import changed Omega to 54 while the form was open; the page adopts the fresh rows.
    view.rerender(<ClientsTable initialData={[ALVEO, { ...OMEGA, client_number: 54 }, ZETA] as never} groups={GROUPS} />)
    fireEvent.submit(saveForm())
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
    const fd = updateClient.mock.calls[0][1] as FormData
    expect(fd.get('client_number_seed')).toBe('53')
    expect(fd.get('client_number')).toBe('53')
  })

  it('opening another company re-seeds the inputs and the seeds', async () => {
    renderTable()
    openEdit('Omega Healthcare')
    openEdit('Alveo Land Corp.')
    expect((document.querySelector('input[name="client_number"]') as HTMLInputElement).value).toBe('131')
    fireEvent.submit(saveForm())
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
    const fd = updateClient.mock.calls[0][1] as FormData
    expect([fd.get('client_number'), fd.get('client_number_seed'), fd.get('client_group_id'), fd.get('client_group_id_seed')]).toEqual(['131', '131', 'g1', 'g1'])
  })

  it('after a partial save (client written, criteria failed) a retry sends the just-saved values as seeds (B2-1)', async () => {
    updateClient.mockResolvedValueOnce({ error: CLIENT_SAVED_CRITERIA_FAILED })
    renderTable()
    openEdit('Alveo Land Corp.')
    fireEvent.change(document.querySelector('input[name="client_number"]') as HTMLInputElement, { target: { value: '0140' } })
    fireEvent.submit(saveForm())
    await waitFor(() => expect(screen.getAllByText(CLIENT_SAVED_CRITERIA_FAILED).length).toBeGreaterThan(0))
    fireEvent.submit(saveForm())
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(2))
    const fd = updateClient.mock.calls[1][1] as FormData
    expect([fd.get('client_number_seed'), fd.get('client_group_id_seed')]).toEqual(['140', 'g1'])
  })

  describe('groups could not be loaded (B2-2 / B2-11)', () => {
    it('turns the CSV, group filter and picker off with visible reasons, and keeps the company group on save', async () => {
      renderTable({ groupsUnavailable: true })
      // The notice says the Group column is off: it is not rendered at all (no column of "—").
      expect(screen.queryByRole('columnheader', { name: 'Group' })).toBeNull()
      expect(screen.getByRole('columnheader', { name: 'Client ID' })).toBeInTheDocument()
      const alveo = within(rowFor('Alveo Land Corp.')!).getAllByRole('cell')
      expect(alveo[1]).toHaveTextContent('131')
      expect(alveo[2]).toHaveTextContent('off')   // the DMC column moves up
      expect(screen.getByRole('button', { name: 'Download CSV' })).toBeDisabled()
      expect(screen.getByText('Groups could not be loaded. Reload to export.')).toBeVisible()
      expect(screen.getByText(/Client groups could not be loaded/)).toBeInTheDocument()
      expect(screen.getByRole('combobox', { name: 'Filter by group' })).toBeDisabled()
      openEdit('Zeta Holdings')
      expect(screen.getByText('Groups could not be loaded. Reload to change the group.')).toBeInTheDocument()
      expect(screen.queryByText('— No group —')).toBeNull()
      fireEvent.submit(saveForm())
      await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
      expect((updateClient.mock.calls[0][1] as FormData).get('client_group_id')).toBe('g1')
    })
    it('the detachment-count reason is visible text too', () => {
      renderTable({ detachmentCountsUnavailable: true })
      expect(screen.getByText('Detachment counts could not be loaded. Reload to export.')).toBeVisible()
    })
  })

  it('an invalid Client ID shows the inline error and disables Save until fixed', () => {
    renderTable()
    openEdit('Omega Healthcare')
    const input = document.querySelector('input[name="client_number"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '12x' } })
    expect(screen.getByText(CLIENT_NUMBER_ERROR)).toBeInTheDocument()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    // B2-10: announced, and tied to the field.
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(CLIENT_NUMBER_ERROR)
    expect(input).toHaveAttribute('aria-describedby', alert.id)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(input, { target: { value: '54' } })
    expect(screen.queryByText(CLIENT_NUMBER_ERROR)).toBeNull()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('a duplicate-holder error returned by updateClient shows in the error banner', async () => {
    const dup = 'Client ID 131 already belongs to Alveo Land Corp.'
    updateClient.mockResolvedValueOnce({ error: dup })
    renderTable()
    openEdit('Omega Healthcare')
    fireEvent.change(document.querySelector('input[name="client_number"]') as HTMLInputElement, { target: { value: '131' } })
    fireEvent.submit(saveForm())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(dup))
    expect(screen.getByText(dup, { selector: 'div' })).toBeInTheDocument()
    expect(screen.getByText('Editing: Omega Healthcare')).toBeInTheDocument()
  })

  it('the add form sends the Client ID and group', async () => {
    addClient.mockResolvedValue({ ok: true })
    renderTable()
    fireEvent.click(screen.getByRole('button', { name: '+ Add Client' }))
    fireEvent.change(document.querySelector('input[name="name"]') as HTMLInputElement, { target: { value: 'New Co' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Client ID' }), { target: { value: '200' } })
    fireEvent.click(screen.getByRole('button', { name: 'Group' }))
    // the toolbar's group filter also lists SM Group as an <option>: scope to the picker's listbox
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'SM Group' }))
    fireEvent.submit(screen.getByRole('button', { name: 'Add' }).closest('form')!)
    await waitFor(() => expect(addClient).toHaveBeenCalledTimes(1))
    const fd = addClient.mock.calls[0][0] as FormData
    expect([fd.get('name'), fd.get('client_number'), fd.get('client_group_id')]).toEqual(['New Co', '200', 'g2'])
  })
})

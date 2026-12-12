import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { deferred, nextRedirect, dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const addClient = vi.fn()
const updateClient = vi.fn()
vi.mock('../actions', () => ({
  addClient: (...a: unknown[]) => addClient(...a),
  updateClient: (...a: unknown[]) => updateClient(...a),
  deleteClient: vi.fn(),
}))
const routerRefresh = vi.fn()
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const ADD_REJECTED = 'Add failed — check your connection and try again. It may already be added.'
const SAVE_REJECTED = 'Save failed — check your connection and try again. It may already be saved.'
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => '/dashboard/admin/clients/companies',
  useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }),
}))
vi.mock('../group-actions', () => ({ createClientGroup: vi.fn() }))
// Heavy children that are irrelevant to saving.
vi.mock('@/components/clients/ClientLogo', () => ({ default: () => null }))
vi.mock('@/components/clients/ClientLogoUpload', () => ({ default: () => null }))
vi.mock('@/components/screening/ScreeningCriteriaFields', () => ({ ScreeningCriteriaFields: () => null }))
vi.mock('../ClientCadenceRollup', () => ({ default: () => null }))
vi.mock('../ClientExperienceStockPanel', () => ({ default: () => null }))
vi.mock('../ClientExitTimingPanel', () => ({ default: () => null }))

import ClientsTable from '../ClientsTable'

const mk = (id: string, name: string) => ({
  id, name, created_at: '2026-01-01T00:00:00Z', is_dmc_enabled: false, signature_mode: 'paper', logo_url: null,
  logo_public: false, partner_since: null, sectors: [], client_email_recipients: null, client_email_cc: null,
  client_email_bcc: null, ddo_email_paused: false, ddo_auto_email_enabled: false, ddo_email_day: null,
  client_number: null, client_group_id: null,
})
const A = mk('a', 'Acme Corp')
const B = mk('b', 'Bravo Inc')
const C = mk('c', 'Cargo Ltd')

const rowFor = (name: string) =>
  Array.from(document.querySelectorAll('tbody tr')).find((r) => r.textContent?.includes(name)) as HTMLElement | undefined
const nameInput = () => document.querySelector('input[name="name"]') as HTMLInputElement
const typeName = (value: string) => fireEvent.change(nameInput(), { target: { value } })
const renderTable = (data = [A, B]) => render(<ClientsTable initialData={data as never} groups={[]} />)
const openAdd = () => {
  const view = renderTable()
  fireEvent.click(screen.getByRole('button', { name: '+ Add Client' }))
  return view
}
const submitAdd = () => fireEvent.submit(screen.getByRole('button', { name: 'Add' }).closest('form')!)
const openEdit = (name: string) => {
  const view = renderTable()
  fireEvent.click(within(rowFor(name)!).getByRole('button', { name: 'Edit' }))
  return view
}
const submitEdit = () => fireEvent.submit(screen.getByRole('button', { name: 'Save' }).closest('form')!)

let reload: ReturnType<typeof vi.fn>
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  addClient.mockResolvedValue({ ok: true })
  updateClient.mockResolvedValue({ ok: true })
  reload = vi.fn()
  window.history.replaceState(null, '', '/')
  // jsdom's window.location is unforgeable: proxy the real one so `search` / `href` keep tracking
  // history.replaceState while `reload` becomes a spy.
  const real = window.location
  vi.stubGlobal('location', new Proxy(real, {
    get(target, prop) {
      if (prop === 'reload') return reload
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  }))
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('ClientsTable add', () => {
  it('success: sends the form, closes it, toasts, never reloads, and lists the new client once the page data revalidates', async () => {
    const slow = deferred<{ ok: true }>()
    addClient.mockReturnValue(slow.promise)
    const view = openAdd()
    typeName('Cargo Ltd')
    submitAdd()
    await waitFor(() => expect(addClient).toHaveBeenCalledTimes(1))
    // Production order: the action's response carries the revalidated route, and the router applies it BEFORE the
    // action promise resolves to the caller — so the new props arrive while our save is still in flight.
    view.rerender(<ClientsTable initialData={[A, B, C] as never} groups={[]} />)
    // waitFor is load tolerance only (rerender() is synchronous under act)
    await waitFor(() => expect(rowFor('Cargo Ltd')).toBeTruthy())
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client added'))
    expect((addClient.mock.calls[0][0] as FormData).get('name')).toBe('Cargo Ltd')
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull()
    expect(screen.getByRole('button', { name: '+ Add Client' })).toBeInTheDocument()
    expect(reload).not.toHaveBeenCalled()
    expect(routerRefresh).not.toHaveBeenCalled() // addClient revalidates the route itself
    expect(rowFor('Cargo Ltd')).toBeTruthy()
  })

  it('a returned { error } keeps the form open with what was typed, shows it inline and as a toast', async () => {
    addClient.mockResolvedValueOnce({ error: 'Client name is required' })
    openAdd()
    typeName('Cargo Ltd')
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Client name is required'))
    expect(screen.getByText('Client name is required', { selector: 'div' })).toBeInTheDocument()
    expect(nameInput().value).toBe('Cargo Ltd')
    expect(toast.success).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('a rejected call (e.g. a stale action id) keeps the form open and shows the fixed sentence, not the caught text', async () => {
    addClient.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openAdd()
    typeName('Cargo Ltd')
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ADD_REJECTED))
    expect(screen.getByText(ADD_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'admin-clients:add-client')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(nameInput().value).toBe('Cargo Ltd')
  })

  it('a rejected add with the server unreachable: no refresh, the connection toast is shown, the failure text and the typed name stay', async () => {
    ping.setReachable(false)
    addClient.mockRejectedValueOnce(new Error('network'))
    openAdd()
    typeName('Cargo Ltd')
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ADD_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(ADD_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(nameInput().value).toBe('Cargo Ltd')
  })

  it('a production-redacted rejection on add gets the maybe-added sentence, not the boilerplate, and re-reads once', async () => {
    addClient.mockRejectedValueOnce(Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '123' }))
    openAdd()
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ADD_REJECTED))
    expect(screen.queryByText(/Server Components render/)).toBeNull()
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and shows no error', async () => {
    addClient.mockRejectedValueOnce(nextRedirect())
    openAdd()
    submitAdd()
    await waitFor(() => expect(addClient).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(document.querySelector('.text-red-600.bg-red-50')).toBeNull()
  })

  it('stays open and disabled while the save is in flight, then closes when it settles', async () => {
    const slow = deferred<{ ok: true }>()
    addClient.mockReturnValue(slow.promise)
    openAdd()
    submitAdd()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled())
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client added'))
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull()
  })
})

describe('ClientsTable edit', () => {
  it('success: sends the id + form, closes the form, strips ?client=, toasts, never reloads, and shows the renamed client once the page data revalidates', async () => {
    window.history.replaceState(null, '', '/?client=b')
    const slow = deferred<{ ok: true }>()
    updateClient.mockReturnValue(slow.promise)
    const view = renderTable() // the deep link opens Bravo's edit form
    expect(screen.getByText('Editing: Bravo Inc')).toBeInTheDocument()
    typeName('Bravo Holdings')
    submitEdit()
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
    // Production order: the action's response carries the revalidated route, and the router applies it BEFORE the
    // action promise resolves to the caller — so the new props arrive while our save is still in flight.
    view.rerender(<ClientsTable initialData={[A, { ...B, name: 'Bravo Holdings' }] as never} groups={[]} />)
    // waitFor is load tolerance only (rerender() is synchronous under act)
    await waitFor(() => expect(rowFor('Bravo Holdings')).toBeTruthy())
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client saved'))
    expect(updateClient).toHaveBeenCalledTimes(1)
    expect(updateClient.mock.calls[0][0]).toBe('b')
    expect((updateClient.mock.calls[0][1] as FormData).get('name')).toBe('Bravo Holdings')
    await waitFor(() => expect(screen.queryByText(/^Editing:/)).toBeNull())
    expect(window.location.search).toBe('')
    expect(reload).not.toHaveBeenCalled()
    expect(routerRefresh).not.toHaveBeenCalled() // updateClient revalidates the route itself
    expect(rowFor('Bravo Holdings')).toBeTruthy() // the adopted rename survives the save settling
    expect(rowFor('Bravo Inc')).toBeUndefined()
  })

  it('the edited client vanishing from the revalidated data (deleted elsewhere) closes the form and strips ?client=', async () => {
    window.history.replaceState(null, '', '/?client=b')
    const view = renderTable()
    expect(screen.getByText('Editing: Bravo Inc')).toBeInTheDocument()
    view.rerender(<ClientsTable initialData={[A] as never} groups={[]} />)
    await waitFor(() => expect(screen.queryByText(/^Editing:/)).toBeNull())
    expect(nameInput()).toBeNull()
    expect(window.location.search).toBe('')
  })

  it('the edited client still present in new data keeps the form open with the typed text and ?client=', async () => {
    window.history.replaceState(null, '', '/?client=b')
    const view = renderTable()
    typeName('Bravo Holdings')
    view.rerender(<ClientsTable initialData={[A, B, C] as never} groups={[]} />)
    expect(screen.getByText('Editing: Bravo Inc')).toBeInTheDocument()
    expect(nameInput().value).toBe('Bravo Holdings')
    expect(window.location.search).toBe('?client=b')
  })

  it('a returned { error } keeps the form open (and the typed name and ?client=), shows it inline and as a toast', async () => {
    updateClient.mockResolvedValueOnce({ error: '1 invalid recipient address(es): nope' })
    window.history.replaceState(null, '', '/?client=b')
    renderTable()
    typeName('Bravo Holdings')
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('1 invalid recipient address(es): nope'))
    expect(screen.getByText('1 invalid recipient address(es): nope', { selector: 'div' })).toBeInTheDocument()
    expect(screen.getByText('Editing: Bravo Inc')).toBeInTheDocument()
    expect(nameInput().value).toBe('Bravo Holdings')
    expect(window.location.search).toBe('?client=b')
    expect(toast.success).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('a partial save ("Client saved, but screening criteria could not be saved") reports the error and still adopts the revalidated rows', async () => {
    const partial = 'Client saved, but screening criteria could not be saved. Open the client and try again.'
    const slow = deferred<{ error: string }>()
    updateClient.mockReturnValue(slow.promise)
    const view = openEdit('Bravo Inc')
    typeName('Bravo Holdings')
    submitEdit()
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
    // updateClient revalidated before returning, so the page data already carries the rename (production order)
    view.rerender(<ClientsTable initialData={[A, { ...B, name: 'Bravo Holdings' }] as never} groups={[]} />)
    slow.resolve({ error: partial })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(partial))
    await waitFor(() => expect(rowFor('Bravo Holdings')).toBeTruthy())
    expect(rowFor('Bravo Inc')).toBeUndefined()
  })

  it('a production-redacted rejection on edit gets the maybe-saved sentence, not the boilerplate, and re-reads once', async () => {
    updateClient.mockRejectedValueOnce(Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '123' }))
    openEdit('Bravo Inc')
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    expect(screen.queryByText(/Server Components render/)).toBeNull()
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(screen.getByText('Editing: Bravo Inc')).toBeInTheDocument()
  })

  it('a rejected edit with the server unreachable: no refresh, the connection toast is shown, the failure text stays and the form stays open', async () => {
    ping.setReachable(false)
    updateClient.mockRejectedValueOnce(new Error('network'))
    openEdit('Bravo Inc')
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(SAVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(screen.getByText('Editing: Bravo Inc')).toBeInTheDocument()
  })

  it('a returned { error } after an unreachable rejection still re-reads (the earlier save may have landed), and an ok after it does not', async () => {
    ping.setReachable(false)
    updateClient.mockRejectedValueOnce(new Error('network'))
    openEdit('Bravo Inc')
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    // the server is back: "Save again" comes back with a returned error (which revalidated nothing)
    ping.setReachable(true)
    updateClient.mockResolvedValueOnce({ error: 'Client name is required' })
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Client name is required'))
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and shows no error', async () => {
    updateClient.mockRejectedValueOnce(nextRedirect())
    openEdit('Bravo Inc')
    submitEdit()
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a rejection with no message shows the same fixed sentence, records the breadcrumb and re-reads once', async () => {
    updateClient.mockRejectedValueOnce(new Error(''))
    openEdit('Bravo Inc')
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'admin-clients:save-client')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })
})

describe('ClientsTable "UIRs required" switch', () => {
  const ON = { ...mk('m', 'Mcdo Corp'), uirs_required: true, uirs_required_since: null }
  const ON_SINCE = { ...mk('p', 'Pine Ltd'), uirs_required: true, uirs_required_since: '2026-11-13' }
  const tick = () => screen.getByRole('checkbox', { name: 'UIRs required' }) as HTMLInputElement
  const openEditOf = (data: unknown[], name: string) => {
    render(<ClientsTable initialData={data as never} groups={[]} />)
    fireEvent.click(within(rowFor(name)!).getByRole('button', { name: 'Edit' }))
  }

  it('the table shows the badge with the switch-on date, or the bare badge when since is NULL, and nothing for an OFF client', () => {
    render(<ClientsTable initialData={[A, ON, ON_SINCE] as never} groups={[]} />)
    expect(rowFor('Pine Ltd')!.textContent).toContain('UIRs required since 13 Nov 2026')
    expect(rowFor('Mcdo Corp')!.textContent).toContain('UIRs required')
    expect(rowFor('Mcdo Corp')!.textContent).not.toContain('since')
    expect(rowFor('Acme Corp')!.textContent).not.toContain('UIRs required')
  })

  it('unticking an ON client asks first: the confirm carries the exact copy, Cancel keeps it ON, and nothing is sent', async () => {
    openEditOf([ON], 'Mcdo Corp')
    expect(tick().checked).toBe(true)
    fireEvent.click(tick())
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent('Turn off UIRs required for Mcdo Corp?')
    expect(dlg).toHaveTextContent('Missed-UIR days for Mcdo Corp stop counting now. If you turn it back on later, days count only from that day.')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(tick().checked).toBe(true)
    expect(updateClient).not.toHaveBeenCalled()
  })

  it('confirming "Turn off" unticks it, and the save sends the seed it opened with and no ticked flag', async () => {
    openEditOf([ON], 'Mcdo Corp')
    fireEvent.click(tick())
    fireEvent.click(await dialogBtn('Turn off'))
    await waitFor(() => expect(tick().checked).toBe(false))
    submitEdit()
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
    const fd = updateClient.mock.calls[0][1] as FormData
    expect(fd.get('uirs_required_seed')).toBe('true')
    expect(fd.has('uirs_required')).toBe(false)
  })

  it('ticking an OFF client needs no confirm and the save sends seed false with the flag on', async () => {
    openEditOf([A], 'Acme Corp')
    expect(tick().checked).toBe(false)
    fireEvent.click(tick())
    expect(screen.queryByRole('alertdialog')).toBeNull()
    submitEdit()
    await waitFor(() => expect(updateClient).toHaveBeenCalledTimes(1))
    const fd = updateClient.mock.calls[0][1] as FormData
    expect(fd.get('uirs_required_seed')).toBe('false')
    expect(fd.get('uirs_required')).toBe('on')
  })
})

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// Link / Not a pair / Undo repaint once: success x1 refresh, returned failure x0, rejection -> ONE refresh (the write may have landed).
// The grouping actions do not revalidatePath; the card is the repaint owner.
const { link, dismiss, undismiss, refresh, breadcrumb, toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  link: vi.fn(),
  dismiss: vi.fn(),
  undismiss: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('../[id]/sub-detachment-actions', () => ({ linkSubDetachment: link }))
vi.mock('../grouping-actions', () => ({ dismissGroupingPair: dismiss, undismissGroupingPair: undismiss }))
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError, dismiss: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))

import SuggestedGroupingsCard from '../SuggestedGroupingsCard'
import type { SuggestedPair } from '@/lib/detachments/parent-matcher'

const pair: SuggestedPair = { mainId: 'm1', subId: 's1', mainName: 'Accenture Cyber Park', subName: 'Accenture Cyber Park ADHOC', qualifier: 'adhoc' }
const pair2: SuggestedPair = { mainId: 'm2', subId: 's2', mainName: 'Accenture Cybergate Two', subName: 'Accenture Cybergate 2 ADHOC', qualifier: 'adhoc' }
const dismissedPair = { mainId: 'm3', subId: 's3', mainName: 'Gateway', subName: 'Gateway ADHOC', qualifier: 'adhoc', dismissedAt: '2026-10-12T01:00:00+00:00', note: 'Two real sites' }

function renderCard(pairs = [pair], dismissed = [dismissedPair]) {
  return render(<SuggestedGroupingsCard pairs={pairs} dismissed={dismissed} />)
}
const linkBtn = (name: RegExp) => screen.getByRole('button', { name })

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('SuggestedGroupingsCard', () => {
  it('renders nothing when there are no pairs and nothing dismissed', () => {
    const { container } = render(<SuggestedGroupingsCard pairs={[]} dismissed={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it('shows the title and each pair as "<sub> → sub-detachment of <main>"', () => {
    renderCard()
    expect(screen.getByRole('heading', { name: 'Suggested main / sub groupings' })).toBeTruthy()
    const item = screen.getAllByRole('listitem')[0]
    expect(item.textContent).toContain('Accenture Cyber Park ADHOC')
    expect(item.textContent).toContain('sub-detachment of')
    expect(within(item).getByRole('link', { name: 'Accenture Cyber Park' }).getAttribute('href')).toBe('/dashboard/admin/clients/detachments/m1')
    expect(within(item).getByRole('link', { name: 'Accenture Cyber Park ADHOC' }).getAttribute('href')).toBe('/dashboard/admin/clients/detachments/s1')
  })

  it('still renders when only dismissed pairs remain (so Undo stays reachable)', () => {
    renderCard([], [dismissedPair])
    expect(screen.getByText(/Dismissed \(1\)/)).toBeTruthy()
  })

  it('Link: linkSubDetachment(main, sub) once, refresh x1, status shown', async () => {
    link.mockResolvedValue({ ok: true })
    renderCard()
    fireEvent.click(linkBtn(/^Link /))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(link).toHaveBeenCalledTimes(1)
    expect(link).toHaveBeenCalledWith('m1', 's1')
    expect(screen.getByRole('status').textContent).toBe('Linked Accenture Cyber Park ADHOC under Accenture Cyber Park.')
  })

  it('Link returned failure: the action text in role=status, refresh x0', async () => {
    link.mockResolvedValue({ ok: false, error: 'A sub-detachment must have the same company and area as its main detachment.' })
    renderCard()
    fireEvent.click(linkBtn(/^Link /))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('A sub-detachment must have the same company and area as its main detachment.'))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Link rejected: fixed failure sentence (never the thrown text), breadcrumb, ONE refresh', async () => {
    link.mockRejectedValue(new Error('socket hang up'))
    renderCard()
    fireEvent.click(linkBtn(/^Link /))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Link failed — check your connection and try again. It may already be linked.'))
    expect(screen.getByRole('status').textContent).not.toContain('socket')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'groupings:link')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Link rejected with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays; a returned failure after it still refreshes once', async () => {
    ping.setReachable(false)
    link.mockRejectedValueOnce(new Error('socket hang up'))
    renderCard()
    fireEvent.click(linkBtn(/^Link /))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect((linkBtn(/^Link /) as HTMLButtonElement).disabled).toBe(false))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toBe('Link failed — check your connection and try again. It may already be linked.')
    // the server is back; the retry comes back with a returned failure (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    link.mockResolvedValueOnce({ ok: false, error: 'Already linked elsewhere.' })
    fireEvent.click(linkBtn(/^Link /))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Already linked elsewhere.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Not a pair -> Save: dismiss once with a null note, refresh x1, status shown', async () => {
    dismiss.mockResolvedValue({ ok: true })
    renderCard()
    fireEvent.click(linkBtn(/^Not a pair/))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(dismiss).toHaveBeenCalledWith({ mainId: 'm1', subId: 's1', expectedNames: ['Accenture Cyber Park', 'Accenture Cyber Park ADHOC'], note: null })
    expect(screen.getByRole('status').textContent).toBe('Marked "Not a pair".')
  })

  it('opening the note form moves focus to the note field; the trimmed note is sent', async () => {
    dismiss.mockResolvedValue({ ok: true })
    renderCard()
    fireEvent.click(linkBtn(/^Not a pair/))
    expect(document.activeElement).toBe(screen.getByLabelText('Note (optional)'))
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: '  two sites  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith(expect.objectContaining({ note: 'two sites' })))
  })

  it('alreadyDismissed counts as success with the other-admin message', async () => {
    dismiss.mockResolvedValue({ ok: true, alreadyDismissed: true })
    renderCard()
    fireEvent.click(linkBtn(/^Not a pair/))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('status').textContent).toBe('Already marked by another admin.')
  })

  it('Cancel closes the note form without calling the action', () => {
    renderCard()
    fireEvent.click(linkBtn(/^Not a pair/))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Note (optional)')).toBeNull()
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('a double click on Save sends one request and disables Save while pending', async () => {
    let release!: (v: unknown) => void
    dismiss.mockReturnValue(new Promise((r) => { release = r }))
    renderCard()
    fireEvent.click(linkBtn(/^Not a pair/))
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    fireEvent.click(save)
    fireEvent.click(save)
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(save.disabled).toBe(true)
    release({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a double click on Link sends one request', async () => {
    let release!: (v: unknown) => void
    link.mockReturnValue(new Promise((r) => { release = r }))
    renderCard()
    const btn = linkBtn(/^Link /) as HTMLButtonElement
    fireEvent.click(btn)
    fireEvent.click(btn)
    expect(link).toHaveBeenCalledTimes(1)
    expect(btn.disabled).toBe(true)
    release({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('while one row is pending, the other rows\' buttons and Undo are disabled', async () => {
    let release!: (v: unknown) => void
    link.mockReturnValue(new Promise((r) => { release = r }))
    renderCard([pair, pair2])
    const [first, second] = screen.getAllByRole('button', { name: /^Link / }) as HTMLButtonElement[]
    fireEvent.click(first)
    expect(second.disabled).toBe(true)
    expect((screen.getAllByRole('button', { name: /^Not a pair/ })[1] as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /^Undo/ }) as HTMLButtonElement).disabled).toBe(true)
    release({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(second.disabled).toBe(false))
  })

  it('Undo on a dismissed pair: undismiss once with the revision seen, refresh x1', async () => {
    undismiss.mockResolvedValue({ ok: true })
    renderCard()
    const item = screen.getByText(/Two real sites/).closest('li') as HTMLElement
    expect(within(item).getByText(/Gateway ADHOC/)).toBeTruthy()
    fireEvent.click(within(item).getByRole('button', { name: /^Undo/ }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(undismiss).toHaveBeenCalledTimes(1)
    expect(undismiss).toHaveBeenCalledWith({ mainId: 'm3', subId: 's3', expectedDismissedAt: '2026-10-12T01:00:00+00:00' })
    expect(screen.getByRole('status').textContent).toBe('Moved back to the suggestions.')
  })

  it('alreadyUndone counts as success with the other-admin message', async () => {
    undismiss.mockResolvedValue({ ok: true, alreadyUndone: true })
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: /^Undo/ }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('status').textContent).toBe('Already moved back by another admin.')
  })

  it('rejected dismiss: fixed sentence, breadcrumb, ONE refresh', async () => {
    dismiss.mockRejectedValue(new Error('boom'))
    renderCard()
    fireEvent.click(linkBtn(/^Not a pair/))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Save failed — check your connection and try again. It may already be saved.'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'groupings:dismiss')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // The refresh that follows the LAST suggestion unmounts the card (nothing left to show), taking its inline status with
  // it — so the outcome is also announced as a toast, which lives above the page and survives the unmount.
  it('a successful Link also toasts the outcome (the card may unmount on refresh)', async () => {
    link.mockResolvedValue({ ok: true })
    renderCard()
    fireEvent.click(linkBtn(/^Link /))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastSuccess).toHaveBeenCalledTimes(1)
    expect(toastSuccess).toHaveBeenCalledWith('Linked Accenture Cyber Park ADHOC under Accenture Cyber Park.')
  })
  it('a successful dismiss and a successful Undo toast too', async () => {
    dismiss.mockResolvedValue({ ok: true })
    undismiss.mockResolvedValue({ ok: true })
    renderCard()
    fireEvent.click(linkBtn(/^Not a pair/))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Marked "Not a pair".'))
    await waitFor(() => expect((screen.getByRole('button', { name: /^Undo/ }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: /^Undo/ }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Moved back to the suggestions.'))
  })
  it('a rejected call toasts the fixed failure sentence (never the thrown text); a returned failure does not toast', async () => {
    link.mockRejectedValueOnce(new Error('socket hang up'))
    renderCard()
    fireEvent.click(linkBtn(/^Link /))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Link failed — check your connection and try again. It may already be linked.'))
    link.mockResolvedValueOnce({ ok: false, error: 'nope' })
    await waitFor(() => expect((linkBtn(/^Link /) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(linkBtn(/^Link /))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('nope'))
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
  })
})

describe('SuggestedGroupingsCard: an ok result repaints through the reachability probe', () => {
  it('Link ok with the server unreachable: no refresh, the connection toast is shown, the success status stays, the buttons unlock', async () => {
    ping.setReachable(false)
    link.mockResolvedValue({ ok: true })
    renderCard()
    fireEvent.click(linkBtn(/^Link /))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toBe('Linked Accenture Cyber Park ADHOC under Accenture Cyber Park.')
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})

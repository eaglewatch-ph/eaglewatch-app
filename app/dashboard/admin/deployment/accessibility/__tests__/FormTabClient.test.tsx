import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, within, waitFor } from '@testing-library/react'

// Failures caught: an admin able to un-lock a locked question; the live preview not following the editor; Reset-all writing to guards
// before Save; a viewer or a not-yet-migrated database being offered an editor / a Save that cannot work.

const save = vi.fn()
const push = vi.fn()
const replace = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, replace }) }))
vi.mock('../form-settings-actions', () => ({ saveAccessibilityFormSettings: (...a: unknown[]) => save(...a) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(), renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))
vi.mock('@/app/(auth)/accessibility/new/actions', () => ({ submitAccessibilityReport: vi.fn() }))

import FormTabClient from '../FormTabClient'
import { DEFAULT_FORM_SETTINGS } from '@/lib/accessibility/form-settings'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

const base = { initial: DEFAULT_FORM_SETTINGS, initialRevision: 0, updatedAt: null, updatedBy: null, available: true, loadFailed: false, canSave: true, cityOptions: [], cityDegraded: false }

describe('FormTabClient', () => {
  it('a locked question cannot be set Hidden or Optional', () => {
    render(<FormTabClient {...base} />)
    const group = screen.getByRole('group', { name: 'Contact Number status' })
    expect((within(group).getByRole('button', { name: 'Hidden' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(group).getByRole('button', { name: 'Optional' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('typing a label updates the live preview; the preview button is disabled and says so', () => {
    const { container } = render(<FormTabClient {...base} />)
    fireEvent.change(container.querySelector('#label-city') as HTMLInputElement, { target: { value: 'Lungsod' } })
    expect(screen.getAllByText('Lungsod', { selector: 'label' }).length).toBeGreaterThan(0)
    const btn = screen.getAllByRole('button', { name: 'Submit Accessibility Report' })[0] as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(screen.getAllByText('Preview — not saved').length).toBeGreaterThan(0)
  })

  it('switching the preview to married shows the spouse question', () => {
    render(<FormTabClient {...base} />)
    expect(screen.queryByText('Gaano kadalas nakikita ang asawa?', { selector: 'label' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Preview as'), { target: { value: 'married' } })
    expect(screen.getAllByText(/Gaano kadalas nakikita ang asawa\?/, { selector: 'label' }).length).toBeGreaterThan(0)
  })

  it('Reset all keeps Save available and calls nothing until Save', async () => {
    const { container } = render(<FormTabClient {...base} initial={{ ...DEFAULT_FORM_SETTINGS, title: 'Custom' }} />)
    fireEvent.change(container.querySelector('#form-title') as HTMLInputElement, { target: { value: 'Other' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reset all to default' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reset all' }))
    expect(save).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a viewer gets the preview and no editor controls', () => {
    const { container } = render(<FormTabClient {...base} canSave={false} />)
    expect(container.querySelector('#form-title')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Contact Number status' })).toBeNull()
  })

  // Failure caught: a viewer silently shown a read-only form with no word on why.
  it('a viewer is told they can view the form but not change it', () => {
    render(<FormTabClient {...base} canSave={false} />)
    expect(screen.getByText('You can view the form; only Deployment editors can change it.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  // Failure caught: "not set up yet" shown for a read that merely failed, with an editor over the built-in wording that a Save would write.
  it('a failed read shows the alert with Retry and no editor or Save', () => {
    const { container } = render(<FormTabClient {...base} available={false} loadFailed />)
    expect(screen.getByText(/Couldn't load the saved form/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.getByText('Guards still see the built-in form.')).toBeTruthy()
    expect(screen.queryByText(/not set up yet/)).toBeNull()
    expect(container.querySelector('#form-title')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  // Failure caught: after a successful Retry (a refresh that keeps client state) the editor reopened on the built-in wording at revision 0, so the next Save hit a conflict.
  it('a successful Retry mounts the editor with the recovered settings and revision', () => {
    const { container, rerender } = render(<FormTabClient {...base} available={false} loadFailed />)
    rerender(<FormTabClient {...base} initial={{ ...DEFAULT_FORM_SETTINGS, title: 'Saved title' }} initialRevision={4} />)
    expect((container.querySelector('#form-title') as HTMLInputElement).value).toBe('Saved title')
    fireEvent.change(container.querySelector('#form-title') as HTMLInputElement, { target: { value: 'Saved title 2' } })
    save.mockResolvedValue({ error: 'x' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenCalledWith(expect.anything(), 4)
  })

  // Failure caught: a refresh whose settings read failed (e.g. "Mark all read" in the bell) remounted the editor and threw away the admin's unsaved draft and revision.
  it('a failed refresh after a good load keeps the unsaved draft and revision through the next good load', () => {
    const saved = { ...DEFAULT_FORM_SETTINGS, title: 'Saved title' }
    const { container, rerender } = render(<FormTabClient {...base} initial={saved} initialRevision={4} />)
    fireEvent.change(container.querySelector('#form-title') as HTMLInputElement, { target: { value: 'My edit' } })
    rerender(<FormTabClient {...base} available={false} loadFailed />)
    expect(screen.getByText(/Couldn't load the saved form/)).toBeTruthy()
    rerender(<FormTabClient {...base} initial={saved} initialRevision={5} />)
    expect((container.querySelector('#form-title') as HTMLInputElement).value).toBe('My edit')
    save.mockResolvedValue({ error: 'x' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ title: 'My edit' }), 4)
  })

  // Failure caught (R3-B1): after a failed refresh the dirty editor stays mounted and its leave guard stays armed, but the failed branch rendered no dialog, so a link click was swallowed with no prompt.
  it('a failed refresh over a dirty draft still shows the leave dialog when a link is clicked', async () => {
    const { container, rerender } = render(<div><a href="?tab=travel">Travel grades</a><FormTabClient {...base} /></div>)
    fireEvent.change(container.querySelector('#form-title') as HTMLInputElement, { target: { value: 'My edit' } })
    rerender(<div><a href="?tab=travel">Travel grades</a><FormTabClient {...base} available={false} loadFailed /></div>)
    expect(screen.getByText(/Couldn't load the saved form/)).toBeTruthy()
    fireEvent.click(screen.getByText('Travel grades'))
    expect(await dialog()).toBeTruthy()
    expect(push).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Discard'))
    expect(replace).toHaveBeenCalledWith('/?tab=travel')
  })

  // Failure caught (R3-B2): a clean form kept the revision it first mounted with after a refresh brought a newer one, so the next Save sent a stale revision and hit a false conflict.
  it('a clean form adopts a newer revision from a refresh, so Save sends it', () => {
    const { container, rerender } = render(<FormTabClient {...base} initialRevision={4} />)
    rerender(<FormTabClient {...base} initial={{ ...DEFAULT_FORM_SETTINGS, title: 'Changed elsewhere' }} initialRevision={5} />)
    expect((container.querySelector('#form-title') as HTMLInputElement).value).toBe('Changed elsewhere')
    fireEvent.change(container.querySelector('#form-title') as HTMLInputElement, { target: { value: 'Mine' } })
    save.mockResolvedValue({ error: 'x' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ title: 'Mine' }), 5)
  })

  // Failure caught (R4-B1): a newer snapshot that arrived while the draft was dirty was marked as seen but never applied, so Discard restored the OLDER saved values and revision and the next Save sent a stale revision.
  it('a newer snapshot that arrived during a dirty draft is applied after Discard, so Save sends its revision', () => {
    const { container, rerender } = render(<FormTabClient {...base} initialRevision={4} />)
    fireEvent.change(container.querySelector('#form-title') as HTMLInputElement, { target: { value: 'My edit' } })
    rerender(<FormTabClient {...base} initial={{ ...DEFAULT_FORM_SETTINGS, title: 'Changed elsewhere' }} initialRevision={5} />)
    expect((container.querySelector('#form-title') as HTMLInputElement).value).toBe('My edit')
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect((container.querySelector('#form-title') as HTMLInputElement).value).toBe('Changed elsewhere')
    fireEvent.change(container.querySelector('#form-title') as HTMLInputElement, { target: { value: 'Mine' } })
    save.mockResolvedValue({ error: 'x' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ title: 'Mine' }), 5)
  })

  // Failure caught (R5-B1): a snapshot left pending during a dirty draft was applied after the form's own Save made it clean, rolling the form back to older values and revision 5, so the next Save sent a stale revision.
  it('a pending older snapshot is not applied after a successful Save; the next Save sends the saved revision', async () => {
    const { container, rerender } = render(<FormTabClient {...base} initialRevision={4} />)
    const title = () => container.querySelector('#form-title') as HTMLInputElement
    fireEvent.change(title(), { target: { value: 'My edit' } })
    rerender(<FormTabClient {...base} initial={{ ...DEFAULT_FORM_SETTINGS, title: 'Changed elsewhere' }} initialRevision={5} />)
    save.mockResolvedValueOnce({ ok: true, revision: 6, updatedAt: '2026-12-10T08:00:00.000Z' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByText('Unsaved changes')).toBeNull())
    expect(title().value).toBe('My edit')
    fireEvent.change(title(), { target: { value: 'My second edit' } })
    save.mockResolvedValue({ error: 'x' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'My second edit' }), 6)
  })

  it('unavailable settings show the amber note and keep Save disabled', () => {
    const { container } = render(<FormTabClient {...base} available={false} />)
    expect(screen.getByRole('status').textContent).toContain('not set up yet')
    fireEvent.change(container.querySelector('#form-title') as HTMLInputElement, { target: { value: 'X' } })
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('clicking an in-app tab link with unsaved edits asks first and does not navigate until Discard', async () => {
    const { container } = render(<div><a href="?tab=travel">Travel grades</a><FormTabClient {...base} /></div>)
    fireEvent.click(screen.getByText('Travel grades'))
    expect(screen.queryByText('Discard your changes?')).toBeNull() // clean form: the click goes straight through
    fireEvent.change(container.querySelector('#form-title') as HTMLInputElement, { target: { value: 'Edited' } })
    fireEvent.click(screen.getByText('Travel grades'))
    expect(await screen.findByText('Discard your changes?')).toBeTruthy()
    expect(push).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    // an armed guard sits on top of history, so the destination replaces it
    expect(replace).toHaveBeenCalledWith('/?tab=travel')
  })
})

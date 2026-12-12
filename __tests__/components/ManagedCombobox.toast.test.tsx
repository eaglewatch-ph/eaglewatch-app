// What the USER sees when they click a toast Undo while another write is still running. Uses the real
// sonner (Toaster rendered), because sonner deletes a toast after its action's onClick unless the click
// was default-prevented: a mocked toast cannot show that the toast vanished.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, configure } from '@testing-library/react'
import { Toaster, toast } from 'sonner'
import ManagedCombobox from '@/components/ManagedCombobox'
import { writeDone } from '../helpers/managed-combobox'

// Same as ManagedCombobox.test.tsx: a write's wait flaked at the 1 s default under full-suite load.
configure({ asyncUtilTimeout: 5000 })
vi.setConfig({ testTimeout: 15000 })
afterEach(() => { cleanup(); toast.dismiss() })

const opts = [{ id: '4', label: 'Cainta', count: 0 }]
const WAIT = 'Wait for the current change to finish, then undo.'
const RENAMED = 'Renamed — 0 records updated.'

const renameTo = (from: string, to: string) => {
  fireEvent.click(screen.getByRole('button', { name: `Rename ${from}` }))
  const edit = screen.getByRole('textbox', { name: `New name for ${from}` })
  fireEvent.change(edit, { target: { value: to } })
  fireEvent.keyDown(edit, { key: 'Enter' })
}
const openMenu = () => {
  const trigger = screen.getByRole('button', { name: 'City' })
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
}

async function setup() {
  let finish!: (v: unknown) => void
  const onRename = vi.fn()
    .mockResolvedValueOnce({ ok: true, option: { id: '4', label: 'Cainta, Rizal' }, merged: false, from: 'Cainta', affected: 0, changeId: 12 })
    .mockReturnValueOnce(new Promise((r) => { finish = r }))
  const onUndo = vi.fn().mockResolvedValue({ ok: true, action: 'rename', fromLabel: 'Cainta', toLabel: 'Cainta, Rizal', optionId: '4', sourceId: null, restored: 0, skipped: 0, restoredIds: {} })
  render(<><Toaster /><ManagedCombobox ariaLabel="City" options={opts} canManage onRename={onRename} onUndo={onUndo} /></>)
  openMenu()
  renameTo('Cainta', 'Cainta, Rizal')
  await screen.findByText(RENAMED)
  await writeDone()
  openMenu()
  renameTo('Cainta, Rizal', 'Cainta B') // second write: left pending
  await waitFor(() => expect(onRename).toHaveBeenCalledTimes(2))
  return { onUndo, finish }
}

describe('toast Undo while another write is running', () => {
  it('keeps the toast on screen, says why nothing happened, and does not undo', async () => {
    const { onUndo, finish } = await setup()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByText(WAIT)).toBeTruthy()
    expect(screen.getByText(RENAMED)).toBeTruthy() // the original toast is still there
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy() // with its Undo button
    expect(onUndo).not.toHaveBeenCalled()
    // React runs async transitions on one shared lane: leave none pending for the next test.
    finish({ ok: true, option: { id: '4', label: 'Cainta B' }, merged: false, from: 'Cainta, Rizal', affected: 0, changeId: null })
    await writeDone()
  })

  it('a repeated busy Undo replaces the “wait” notice instead of stacking another one', async () => {
    const { onUndo, finish } = await setup()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await screen.findByText(WAIT)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await new Promise((r) => setTimeout(r, 50)) // let sonner render any extra toasts
    expect(screen.getAllByText(WAIT)).toHaveLength(1)
    expect(onUndo).not.toHaveBeenCalled()
    finish({ ok: true, option: { id: '4', label: 'Cainta B' }, merged: false, from: 'Cainta, Rizal', affected: 0, changeId: null })
    await writeDone()
  })

  it('once the write has finished, the same toast’s Undo performs the undo', async () => {
    const { onUndo, finish } = await setup()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await screen.findByText(WAIT)
    finish({ ok: true, option: { id: '4', label: 'Cainta B' }, merged: false, from: 'Cainta, Rizal', affected: 0, changeId: null })
    await writeDone()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(onUndo).toHaveBeenCalledWith(12))
    expect(await screen.findByText('Undone.')).toBeTruthy()
  })
})

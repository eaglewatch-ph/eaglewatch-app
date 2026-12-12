import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

const setClientHeadSas = vi.fn()
vi.mock('../actions', () => ({
  setClientHeadSas: (...a: unknown[]) => setClientHeadSas(...a),
}))

type Picked = { id: string; full_name: string; status: string | null }
let lastPickerProps: Record<string, unknown> = {}
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: (props: { onChange?: (e: Picked | null) => void } & Record<string, unknown>) => {
    lastPickerProps = props
    return (
      <div>
        <button type="button" onClick={() => props.onChange?.({ id: 'e9', full_name: 'New Person', status: 'on_duty' })}>
          pick-new
        </button>
        <button type="button" onClick={() => props.onChange?.({ id: 'e1', full_name: 'Manorek', status: 'on_duty' })}>
          pick-existing
        </button>
      </div>
    )
  },
}))

import HeadSaEditor, { type HeadSaRow } from '../HeadSaEditor'

const row = (over: Partial<HeadSaRow> = {}): HeadSaRow => ({
  employeeId: 'e1', fullName: 'Manorek', employeeType: 'sa', status: 'on_duty',
  hasSupervisorRole: true, linked: true, hasUsableLogin: true, ...over,
})
const renderEditor = (initial: HeadSaRow[], canEdit = true) =>
  render(<HeadSaEditor clientId="c1" clientName="Acme" initial={initial} canEdit={canEdit} />)

beforeEach(() => { setClientHeadSas.mockResolvedValue({ ok: true, data: [row()] }) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('HeadSaEditor', () => {
  it('renders a chip per initial head SA and restricts the picker to SAs', () => {
    renderEditor([row(), row({ employeeId: 'e2', fullName: 'Jaymon A.' })])
    expect(screen.getByText('Manorek')).toBeInTheDocument()
    expect(screen.getByText('Jaymon A.')).toBeInTheDocument()
    expect(lastPickerProps.searchOpts).toEqual({ employeeTypes: ['sa'] })
    expect(lastPickerProps.name).toBe('head_sa_add')
  })

  it('x removes a chip', () => {
    renderEditor([row(), row({ employeeId: 'e2', fullName: 'Jaymon A.' })])
    fireEvent.click(screen.getByRole('button', { name: 'Remove Manorek as head SA' }))
    expect(screen.queryByText('Manorek')).not.toBeInTheDocument()
    expect(screen.getByText('Jaymon A.')).toBeInTheDocument()
  })

  it('picking an employee adds a chip; picking one already present adds nothing', () => {
    renderEditor([row()])
    fireEvent.click(screen.getByText('pick-new'))
    expect(screen.getByText('New Person')).toBeInTheDocument()
    fireEvent.click(screen.getByText('pick-existing'))
    expect(screen.getAllByText('Manorek')).toHaveLength(1)
  })

  it('Save sends the ids in chip order and shows Saved', async () => {
    renderEditor([row()])
    fireEvent.click(screen.getByText('pick-new'))
    setClientHeadSas.mockResolvedValue({ ok: true, data: [row(), row({ employeeId: 'e9', fullName: 'New Person' })] })
    fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
    await waitFor(() => expect(setClientHeadSas).toHaveBeenCalledWith('c1', ['e1', 'e9']))
    expect(await screen.findByText('Saved')).toBeInTheDocument()
  })

  it('shows the action error inline and no Saved', async () => {
    setClientHeadSas.mockResolvedValue({ error: 'Only SAs can be head SA' })
    renderEditor([row()])
    fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Only SAs can be head SA')
    expect(screen.queryByText('Saved')).not.toBeInTheDocument()
  })

  it('shows an inline error when the action rejects', async () => {
    setClientHeadSas.mockRejectedValue(new Error('stale action id'))
    renderEditor([row()])
    fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the head SA list')
  })

  it('disables Save while the request is in flight', async () => {
    let release!: (v: unknown) => void
    setClientHeadSas.mockReturnValue(new Promise((r) => { release = r }))
    renderEditor([row()])
    fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled()
    release({ ok: true, data: [row()] })
    await screen.findByText('Saved')
  })

  it('disables the picker and the remove buttons while saving', async () => {
    let release!: (v: unknown) => void
    setClientHeadSas.mockReturnValue(new Promise((r) => { release = r }))
    renderEditor([row()])
    fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
    await screen.findByRole('button', { name: 'Saving…' })
    expect(screen.getByText('pick-new')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Remove Manorek as head SA' })).toBeDisabled()
    release({ ok: true, data: [row()] })
    await screen.findByText('Saved')
    expect(screen.getByText('pick-new')).toBeEnabled()
  })

  it('a just-added chip says "Save to check login", never a clean state', () => {
    renderEditor([row()])
    fireEvent.click(screen.getByText('pick-new'))
    expect(screen.getByText('Save to check login')).toBeInTheDocument()
  })

  it('after Save the server rows replace the chips: the warning renders and the hint is gone', async () => {
    renderEditor([row()])
    fireEvent.click(screen.getByText('pick-new'))
    setClientHeadSas.mockResolvedValue({
      ok: true,
      data: [row(), row({ employeeId: 'e9', fullName: 'New Person', hasSupervisorRole: false })],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
    expect(await screen.findByText("Login lacks the supervisor role — UIR edits won't work")).toBeInTheDocument()
    expect(screen.queryByText('Save to check login')).not.toBeInTheDocument()
  })

  it('sorts chips by name after Save', async () => {
    renderEditor([row({ employeeId: 'e1', fullName: 'Zed' })])
    fireEvent.click(screen.getByText('pick-new'))
    setClientHeadSas.mockResolvedValue({
      ok: true,
      data: [row({ employeeId: 'e1', fullName: 'Zed' }), row({ employeeId: 'e9', fullName: 'Abe' })],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
    await screen.findByText('Saved')
    const names = screen.getAllByRole('listitem').map((li) => li.textContent?.replace('×', '').trim())
    expect(names).toEqual(['Abe', 'Zed'])
  })

  it('keeps the known name when the server could not re-read a saved row', async () => {
    renderEditor([row()])
    setClientHeadSas.mockResolvedValue({
      ok: true,
      data: [row({ fullName: '(name unavailable)', unverified: 'unavailable', linked: false, hasUsableLogin: false })],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
    expect(await screen.findByText('Login status unavailable — reload to check')).toBeInTheDocument()
    expect(screen.getByText('Manorek')).toBeInTheDocument()
  })

  describe('heads unavailable (initial = null)', () => {
    it('shows the reload message, no "No head SA set", and disables add / remove / Save', () => {
      render(<HeadSaEditor clientId="c1" clientName="Acme" initial={null} canEdit />)
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load head SAs — reload the page")
      expect(screen.queryByText('No head SA set.')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Save head SAs' })).toBeDisabled()
      expect(screen.getByText('pick-new').closest('fieldset')).toBeDisabled()
    })

    it('Save never calls the action while unavailable', () => {
      render(<HeadSaEditor clientId="c1" clientName="Acme" initial={null} canEdit />)
      fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
      expect(setClientHeadSas).not.toHaveBeenCalled()
    })

    it('recovers on a null -> loaded rerender: the loaded chips show and Save sends THEIR ids, never an empty list', async () => {
      const { rerender } = render(<HeadSaEditor clientId="c1" clientName="Acme" initial={null} canEdit />)
      expect(screen.getByRole('button', { name: 'Save head SAs' })).toBeDisabled()
      // e.g. the client logo save revalidated the page and the heads read now succeeds
      rerender(<HeadSaEditor clientId="c1" clientName="Acme" initial={[row(), row({ employeeId: 'e2', fullName: 'Jaymon A.' })]} canEdit />)
      expect(screen.getByText('Manorek')).toBeInTheDocument()
      expect(screen.getByText('Jaymon A.')).toBeInTheDocument()
      expect(screen.queryByText('No head SA set.')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Save head SAs' }))
      await waitFor(() => expect(setClientHeadSas).toHaveBeenCalledWith('c1', ['e1', 'e2']))
    })

    it('a loaded -> loaded rerender keeps unsaved chip edits (the remount is only for availability changes)', () => {
      const { rerender } = render(<HeadSaEditor clientId="c1" clientName="Acme" initial={[row()]} canEdit />)
      fireEvent.click(screen.getByText('pick-new'))
      rerender(<HeadSaEditor clientId="c1" clientName="Acme" initial={[row()]} canEdit />)
      expect(screen.getByText('New Person')).toBeInTheDocument()
    })

    it('loaded -> null locks the editor again (and Save stays inert)', () => {
      const { rerender } = render(<HeadSaEditor clientId="c1" clientName="Acme" initial={[row()]} canEdit />)
      rerender(<HeadSaEditor clientId="c1" clientName="Acme" initial={null} canEdit />)
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load head SAs")
      expect(screen.getByRole('button', { name: 'Save head SAs' })).toBeDisabled()
      expect(screen.queryByText('Manorek')).not.toBeInTheDocument()
    })

    it('rows kept with unknown login status show a neutral hint and remain removable', () => {
      renderEditor([row({ unverified: 'unavailable', hasSupervisorRole: null })])
      const hint = screen.getByText('Login status unavailable — reload to check')
      expect(hint.className).toContain('text-gray-500')
      expect(hint.className).not.toContain('amber')
      expect(screen.getByRole('button', { name: 'Save head SAs' })).toBeEnabled()
    })
  })

  describe('warnings', () => {
    it('employee_type other than sa', () => {
      renderEditor([row({ employeeType: 'supervisor' })])
      expect(screen.getByText('Not an SA — no effect')).toBeInTheDocument()
    })
    it('missing supervisor role', () => {
      renderEditor([row({ hasSupervisorRole: false })])
      expect(screen.getByText("Login lacks the supervisor role — UIR edits won't work")).toBeInTheDocument()
    })
    it('inactive status', () => {
      renderEditor([row({ status: 'resigned' })])
      expect(screen.getByText('Not active — no effect')).toBeInTheDocument()
    })
    it('no login linked', () => {
      renderEditor([row({ linked: false, hasUsableLogin: false, hasSupervisorRole: null })])
      expect(screen.getByText('No login linked — no effect')).toBeInTheDocument()
    })
    it('linked login that is not usable (inactive / no sa role)', () => {
      renderEditor([row({ linked: true, hasUsableLogin: false, hasSupervisorRole: null })])
      expect(screen.getByText('No active SA login — no effect')).toBeInTheDocument()
    })
    it('a usable login with the supervisor role shows no warning', () => {
      renderEditor([row()])
      expect(screen.queryByText(/no effect|lacks the supervisor/)).not.toBeInTheDocument()
    })
  })

  it('canEdit=false renders read-only chips: no picker, no Save, no remove', () => {
    renderEditor([row()], false)
    expect(screen.getByText('Manorek')).toBeInTheDocument()
    expect(screen.queryByText('pick-new')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Save head SAs/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument()
  })
})

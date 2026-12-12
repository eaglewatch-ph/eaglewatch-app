// QuickFile has FOUR hand-written document Escape listeners (FileForGuardModal, the movement
// FormShell, RequestFormShell, and RequestPanel's no-detachment branch). Each one used to close
// its surface on every Escape — including the Escape that was meant for a confirm dialog layered
// above it. They now yield when a Radix dialog is open OR already consumed the event.
//
// Real Radix closes its dialog in a document CAPTURE listener and calls preventDefault(); React
// flushes the unmount before any bubble listener runs, so the DOM query alone misses (PR B).
// The "consumed" cases therefore keep NO dialog in the DOM and stand in for Radix with a capture
// listener, firing inside act() on document.body — a pre-prevented event dispatched straight on
// window passes even without the guard.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/components/guard-requests/forms/RequestVacationLeaveForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestSwapDayOffForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestConsecutiveDayOffForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestTransferForm', () => ({ default: () => null }))

import FileForGuardModal from '@/components/deployment/FileForGuardModal'
import FormShell from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/FormShell'
import RequestFormShell from '@/components/guard-requests/forms/RequestFormShell'
import RequestPanel from '../RequestPanel'

const onClose = vi.fn()

const surfaces: Record<string, () => ReactNode> = {
  FileForGuardModal: () => (
    <FileForGuardModal open onClose={onClose} title="File for guard"><div>body</div></FileForGuardModal>
  ),
  'movement FormShell': () => (
    <FormShell
      movementType="on_duty" guardName="Dela Cruz, Juan" pending={false}
      tabs={[{ key: 'a', label: 'Details', body: <div>body</div> }]}
      onClose={onClose} onSubmit={vi.fn()}
    />
  ),
  RequestFormShell: () => (
    <RequestFormShell
      title="Vacation leave" step={1} requestType="vacation_leave"
      guardId="g1" guardName="Dela Cruz, Juan" guardCode="G-1" detachmentLabel="Det"
      onClose={onClose} onSubmit={vi.fn()} pending={false} error={null}
    >
      {{ request: <div>r</div>, detachment: <div>d</div>, guard: <div>g</div>, recommend: <div>rec</div> }}
    </RequestFormShell>
  ),
  'RequestPanel (guard without a detachment)': () => (
    <RequestPanel userId="u1"
      guard={{ id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', guard_position: 'SG', detachment_id: '', photo_url: null }}
      onClose={onClose} onSubmitted={vi.fn()} toggle={null} banner={null}
    />
  ),
}

const alertAbove = (
  <ConfirmActionDialog open onOpenChange={() => {}} title="Discard?" description="d" confirmLabel="Discard" onConfirm={() => {}} />
)

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe.each(Object.entries(surfaces))('%s Escape listener', (_name, surface) => {
  it('with no dialog open, Escape closes it (control)', () => {
    render(<>{surface()}</>)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('with a confirm alertdialog open above it, Escape does not close it', async () => {
    const { rerender } = render(<>{surface()}</>)
    rerender(<>{surface()}{alertAbove}</>)
    await dialog()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('an open dialog layer that did not consume the Escape (still in the DOM, not defaultPrevented) still blocks the close', () => {
    // Radix normally preventDefault()s the Escape it handles, which would satisfy the
    // defaultPrevented half of the guard on its own; this layer leaves the event alone so only
    // the open-dialog query can hold the surface open.
    render(<>{surface()}<div role="dialog" data-state="open" /></>)
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('an Escape a dialog already consumed (defaultPrevented, dialog gone from the DOM) does not close it', async () => {
    render(<>{surface()}</>)
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    const consume = (e: KeyboardEvent) => e.preventDefault()
    document.addEventListener('keydown', consume, true)
    let notPrevented = true
    try {
      await act(async () => { notPrevented = fireEvent.keyDown(document.body, { key: 'Escape' }) })
    } finally {
      document.removeEventListener('keydown', consume, true)
    }
    expect(notPrevented).toBe(false) // the capture listener really did consume it
    expect(onClose).not.toHaveBeenCalled()
  })
})

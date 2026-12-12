import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const recordDeploymentSoundoff = vi.fn()
vi.mock('@/lib/deployment-soundoff/record', () => ({
  recordDeploymentSoundoff: (...a: unknown[]) => recordDeploymentSoundoff(...a),
}))

import RecordArrivalModal from '@/components/arrival-soundoff/RecordArrivalModal'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

function setup() {
  const onClose = vi.fn()
  const onRecorded = vi.fn()
  render(<RecordArrivalModal open onClose={onClose} movementId="ao-1" guardName="Juan" onRecorded={onRecorded} />)
  return { onClose, onRecorded }
}

describe('RecordArrivalModal', () => {
  beforeEach(() => { cleanup(); recordDeploymentSoundoff.mockReset() })

  it('plain success closes the modal', async () => {
    recordDeploymentSoundoff.mockResolvedValue({ ok: true, data: { id: 'a1' } })
    const { onClose, onRecorded } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Record arrival' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onRecorded).toHaveBeenCalledTimes(1)
  })

  it('asks the action not to revalidate — onRecorded (the caller\'s router.refresh) is the one render', async () => {
    recordDeploymentSoundoff.mockResolvedValue({ ok: true, data: { id: 'a1' } })
    const { onRecorded } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Record arrival' }))
    await waitFor(() => expect(onRecorded).toHaveBeenCalledTimes(1))
    expect(recordDeploymentSoundoff).toHaveBeenCalledWith(expect.objectContaining({ movementId: 'ao-1', revalidate: false }))
  })

  it('alreadyRecorded stays open with a status notice, refreshes, disables Record and relabels Cancel', async () => {
    recordDeploymentSoundoff.mockResolvedValue({
      ok: true,
      data: { id: 'a1', alreadyRecorded: { soundedOffAt: '2026-09-29T23:42:00.000Z', recordedBy: 'supervisor' } },
    })
    const { onClose, onRecorded } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Record arrival' }))
    const notice = await screen.findByRole('status')
    expect(notice.textContent).toMatch(/Arrival already recorded/)
    expect(notice.textContent).toContain('by a supervisor')
    expect(notice.textContent).toContain('Nothing new was saved')
    expect(onRecorded).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Record arrival' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  })

  it('an error shows the message and keeps the modal open', async () => {
    recordDeploymentSoundoff.mockResolvedValue({ error: 'Nope.' })
    const { onClose, onRecorded } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Record arrival' }))
    await screen.findByText('Nope.')
    expect(onClose).not.toHaveBeenCalled()
    expect(onRecorded).not.toHaveBeenCalled()
  })

  it('a signed-out rejection (the middleware 401) shows the signed-out note, stays open and keeps the typed note', async () => {
    recordDeploymentSoundoff.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    const { onClose, onRecorded } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Record arrival' }))
    expect((await screen.findByText(SIGNED_OUT_NOTE)).textContent).toBe(SIGNED_OUT_NOTE)
    expect(onClose).not.toHaveBeenCalled()
    expect(onRecorded).not.toHaveBeenCalled()
  })

  it('any other rejection keeps the fixed retry sentence', async () => {
    recordDeploymentSoundoff.mockRejectedValue(new Error('boom'))
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'Record arrival' }))
    expect((await screen.findByText('Something went wrong. Please try again.')).textContent).toBe('Something went wrong. Please try again.')
  })
})

describe('RecordArrivalModal focus return', () => {
  beforeEach(() => { cleanup() })

  // Radix hands focus back only to a registered DialogTrigger; this dialog has none, so closing left focus on <body>
  // and a keyboard user lost their place in the list.
  function Harness() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>Open it</button>
        <RecordArrivalModal open={open} onClose={() => setOpen(false)} movementId="ao-1" guardName="Juan" onRecorded={() => {}} />
      </>
    )
  }

  it('Escape puts focus back on the button that opened it', async () => {
    render(<Harness />)
    const opener = screen.getByRole('button', { name: 'Open it' })
    opener.focus()
    fireEvent.click(opener)
    await screen.findByRole('dialog')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })
})

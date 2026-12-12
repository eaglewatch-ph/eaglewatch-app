import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const recordDeploymentSoundoffBulk = vi.fn()
vi.mock('@/lib/deployment-soundoff/record', () => ({
  recordDeploymentSoundoffBulk: (...a: unknown[]) => recordDeploymentSoundoffBulk(...a),
}))

import BulkRecordArrivalModal from '@/components/arrival-soundoff/BulkRecordArrivalModal'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

function setup() {
  const onClose = vi.fn()
  const onDone = vi.fn()
  render(<BulkRecordArrivalModal open onClose={onClose} movementIds={['a', 'b', 'c']} onDone={onDone} />)
  return { onClose, onDone }
}
const click = () => fireEvent.click(screen.getByRole('button', { name: 'Record arrival (3)' }))

describe('BulkRecordArrivalModal', () => {
  beforeEach(() => { cleanup(); recordDeploymentSoundoffBulk.mockReset() })

  it('all freshly recorded → onDone then close', async () => {
    recordDeploymentSoundoffBulk.mockResolvedValue({ ok: true, recorded: 3, alreadyRecorded: 0, failed: 0, errors: [] })
    const { onClose, onDone } = setup()
    click()
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onDone).toHaveBeenCalledWith({ recorded: 3, alreadyRecorded: 0, failed: 0 })
  })

  it('some already recorded (no failures) → info notice, stays open, onDone gets the counts', async () => {
    recordDeploymentSoundoffBulk.mockResolvedValue({ ok: true, recorded: 1, alreadyRecorded: 2, failed: 0, errors: [] })
    const { onClose, onDone } = setup()
    click()
    const notice = await screen.findByRole('status')
    expect(notice.textContent).toContain('Recorded 1.')
    expect(notice.textContent).toContain('2 already had an arrival')
    expect(onClose).not.toHaveBeenCalled()
    expect(onDone).toHaveBeenCalledWith({ recorded: 1, alreadyRecorded: 2, failed: 0 })
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
  })

  it('failures → error text (not the info notice), stays open', async () => {
    recordDeploymentSoundoffBulk.mockResolvedValue({ ok: true, recorded: 1, alreadyRecorded: 1, failed: 1, errors: ['Not active'] })
    const { onClose } = setup()
    click()
    await screen.findByText(/1 failed: Not active/)
    expect(screen.queryByRole('status')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a signed-out rejection shows the signed-out note and stays open', async () => {
    recordDeploymentSoundoffBulk.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    const { onClose } = setup()
    click()
    expect((await screen.findByText(SIGNED_OUT_NOTE)).textContent).toBe(SIGNED_OUT_NOTE)
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('BulkRecordArrivalModal focus return', () => {
  beforeEach(() => { cleanup() })

  // Radix hands focus back only to a registered DialogTrigger; this dialog has none, so closing left focus on <body>
  // and a keyboard user lost their place in the list.
  function Harness() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>Open it</button>
        <BulkRecordArrivalModal open={open} onClose={() => setOpen(false)} movementIds={['a']} onDone={() => {}} />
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

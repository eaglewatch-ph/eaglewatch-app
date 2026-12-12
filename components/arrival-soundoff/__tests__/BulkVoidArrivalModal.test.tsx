import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

// voidDeploymentSoundoffBulk never revalidates, so onDone (the caller's
// router.refresh) must fire on every outcome that voided anything — a partial
// failure included — or the voided rows stay on screen.

const voidDeploymentSoundoffBulk = vi.fn()
vi.mock('@/lib/deployment-soundoff/record', () => ({
  voidDeploymentSoundoffBulk: (...a: unknown[]) => voidDeploymentSoundoffBulk(...a),
}))

import BulkVoidArrivalModal from '@/components/arrival-soundoff/BulkVoidArrivalModal'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

function setup() {
  const onClose = vi.fn()
  const onDone = vi.fn()
  render(<BulkVoidArrivalModal open onClose={onClose} soundoffIds={['s1', 's2']} onDone={onDone} />)
  fireEvent.change(screen.getByPlaceholderText(/wrong shift/), { target: { value: 'wrong shift' } })
  fireEvent.click(screen.getByRole('button', { name: 'Remove arrival record (2)' }))
  return { onClose, onDone }
}

describe('BulkVoidArrivalModal', () => {
  beforeEach(() => { cleanup(); voidDeploymentSoundoffBulk.mockReset() })

  it('all voided → onDone then close', async () => {
    voidDeploymentSoundoffBulk.mockResolvedValue({ ok: true, voided: 2, failed: 0, errors: [] })
    const { onClose, onDone } = setup()
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onDone).toHaveBeenCalledWith({ voided: 2, failed: 0 })
    expect(voidDeploymentSoundoffBulk).toHaveBeenCalledWith({ ids: ['s1', 's2'], reason: 'wrong shift' })
  })

  it('partial failure → onDone (refresh the voided one), error shown, stays open', async () => {
    voidDeploymentSoundoffBulk.mockResolvedValue({ ok: true, voided: 1, failed: 1, errors: ['Nope.'] })
    const { onClose, onDone } = setup()
    await screen.findByText(/Removed 1, 1 failed: Nope\./)
    expect(onDone).toHaveBeenCalledWith({ voided: 1, failed: 1 })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a refused batch (nothing written) → error, no onDone', async () => {
    voidDeploymentSoundoffBulk.mockResolvedValue({ error: 'limited' })
    const { onClose, onDone } = setup()
    await screen.findByText('limited')
    expect(onDone).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a signed-out rejection shows the signed-out note and stays open', async () => {
    voidDeploymentSoundoffBulk.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    const { onClose } = setup()
    expect((await screen.findByText(SIGNED_OUT_NOTE)).textContent).toBe(SIGNED_OUT_NOTE)
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('BulkVoidArrivalModal focus return', () => {
  beforeEach(() => { cleanup() })

  // Radix hands focus back only to a registered DialogTrigger; this dialog has none, so closing left focus on <body>
  // and a keyboard user lost their place in the list.
  function Harness() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>Open it</button>
        <BulkVoidArrivalModal open={open} onClose={() => setOpen(false)} soundoffIds={['s1']} onDone={() => {}} />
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

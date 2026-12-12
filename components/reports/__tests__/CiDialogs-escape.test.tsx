import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useCallback, useState } from 'react'
import { flushSync } from 'react-dom'

// The REAL CiEmailPreviewDialog opened over the REAL CiBulkConfirmModal, the way
// IncidentDashboard stacks them. Both listen for Escape on `document`, and which
// listener runs first depends on registration order — so the harness re-renders
// the parent with an UNSTABLE onCancel to push the bulk dialog's listener AFTER
// the preview's (the order that used to close both layers with one keypress).
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  getIncidentEmailPreview: vi.fn(async () => ({
    ok: true,
    data: {
      subject: 's', html: '<p>hi</p>', to: ['a@x.ph'], cc: [], bcc: [],
      wouldBeSkipped: false, shareLinkWouldMint: false, incidentLabel: 'INC-1 · Site',
    },
  })),
}))

import CiBulkConfirmModal from '../CiBulkConfirmModal'
import CiEmailPreviewDialog from '../CiEmailPreviewDialog'

// jsdom has no layout, so offsetParent is always null and useFocusTrap's visibility
// filter would drop everything (same shim as CiBulkConfirmModal.test.tsx).
const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', desc) })
afterEach(() => cleanup())

function Harness({ onCancelSpy }: { onCancelSpy: () => void }) {
  const [bulkOpen, setBulkOpen] = useState(true)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [pending, setPending] = useState(false)
  // Both handlers are stable, as in IncidentDashboard.
  const cancel = useCallback(() => { onCancelSpy(); setBulkOpen(false) }, [onCancelSpy])
  // In a browser a real keypress flushes the preview's unmount (and its trap cleanup) in a microtask
  // BEFORE the next document listener runs; a scripted dispatch cannot, so this uses flushSync.
  const closePreview = useCallback(() => flushSync(() => setPreviewOpen(false)), [])
  return (
    <>
      {/* Flipping `pending` re-runs the bulk dialog's effect, which re-registers its Escape listener
          AFTER the preview's — the registration order in which the bulk listener runs second. */}
      <button type="button" onClick={() => setPending((v) => !v)}>flip pending</button>
      {bulkOpen && (
        <CiBulkConfirmModal
          mode="email_sent" count={2} pending={pending} error={null}
          onConfirm={() => {}} onCancel={cancel}
          onPreview={() => setPreviewOpen(true)}
        />
      )}
      <CiEmailPreviewDialog open={previewOpen} onClose={closePreview} incidentId="i1" />
    </>
  )
}

describe('Escape with the email preview open over the bulk dialog', () => {
  it('the first Escape closes only the preview (focus back in the bulk dialog); the second closes the bulk dialog', async () => {
    const cancelSpy = vi.fn()
    render(<Harness onCancelSpy={cancelSpy} />)
    const previewBtn = screen.getByRole('button', { name: 'Preview email' })
    previewBtn.focus()
    fireEvent.click(previewBtn)
    await act(async () => {})
    expect(screen.getByRole('dialog', { name: 'Email preview' })).toBeInTheDocument()

    // Re-register the bulk dialog's listener so it sits AFTER the preview's (pending true, then back).
    fireEvent.click(screen.getByRole('button', { name: 'flip pending' }))
    fireEvent.click(screen.getByRole('button', { name: 'flip pending' }))
    await act(async () => {})

    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
    expect(screen.queryByRole('dialog', { name: 'Email preview' })).toBeNull()
    expect(cancelSpy).not.toHaveBeenCalled()
    const bulk = screen.getByRole('dialog', { name: 'Review & email 2 incidents?' })
    expect(bulk.contains(document.activeElement)).toBe(true)

    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: 'Review & email 2 incidents?' })).toBeNull()
  })
})

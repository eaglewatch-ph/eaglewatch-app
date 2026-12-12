import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import CiBulkConfirmModal, { CiBulkRecipientFields } from '../CiBulkConfirmModal'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { tooManySelected } from '@/lib/critical-incidents/status-transition'

// jsdom has no layout, so offsetParent is always null and useFocusTrap's visibility
// filter would drop everything. Treat attached elements as visible (same shim as
// lib/__tests__/use-focus-trap.stack.test.tsx).
const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', desc) })
afterEach(() => cleanup())

/** Stands in for CiEmailPreviewDialog: a second trap opened on top. */
function PreviewOnTop() {
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(true, ref)
  return <div ref={ref}><button type="button">close preview</button></div>
}

const base = () => ({ count: 2, pending: false, error: null, onConfirm: vi.fn(), onCancel: vi.fn() })

describe('CiBulkConfirmModal', () => {
  it('is a named modal dialog, takes focus, and locks page scroll until unmounted', () => {
    const { unmount } = render(<CiBulkConfirmModal {...base()} mode="resolved" />)
    const dialog = screen.getByRole('dialog', { name: 'Mark 2 incidents resolved?' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.body.style.overflow).toBe('hidden')
    unmount()
    expect(document.body.style.overflow).toBe('')
  })

  it('Escape cancels when idle', () => {
    const p = base()
    render(<CiBulkConfirmModal {...p} mode="email_sent" />)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(p.onCancel).toHaveBeenCalledTimes(1)
  })

  it('while a send is in flight, Escape and the backdrop do nothing and the buttons are off', () => {
    const p = { ...base(), pending: true }
    render(<CiBulkConfirmModal {...p} mode="email_sent" />)
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('dialog').parentElement!)
    expect(p.onCancel).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Working…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })

  it('one Escape closes only the top layer: with the email preview open on top, the bulk dialog stays', () => {
    const p = base()
    render(<><CiBulkConfirmModal {...p} mode="resend" /><PreviewOnTop /></>)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(p.onCancel).not.toHaveBeenCalled()
  })

  it('a backdrop click cancels; a click inside the panel does not', () => {
    const p = base()
    render(<CiBulkConfirmModal {...p} mode="resolved" />)
    fireEvent.click(screen.getByRole('dialog'))
    expect(p.onCancel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('dialog').parentElement!)
    expect(p.onCancel).toHaveBeenCalledTimes(1)
  })

  it('over the email cap: states the count, hides the compose fields, disables Send and Preview', () => {
    const onPreview = vi.fn()
    render(
      <CiBulkConfirmModal {...base()} count={51} mode="email_sent" onPreview={onPreview}>
        <p>compose fields</p>
      </CiBulkConfirmModal>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent(tooManySelected(51, 50, true))
    expect(screen.getByRole('button', { name: 'Send 51 emails' })).toBeDisabled()
    expect(screen.queryByText('compose fields')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Preview email' })).toBeNull()
  })

  it('the status cap is 200: 200 may go, 201 may not', () => {
    const { unmount } = render(<CiBulkConfirmModal {...base()} count={200} mode="resolved" />)
    expect(screen.getByRole('button', { name: 'Mark Resolved' })).toBeEnabled()
    unmount()
    render(<CiBulkConfirmModal {...base()} count={201} mode="resolved" />)
    expect(screen.getByRole('alert')).toHaveTextContent(tooManySelected(201, 200, false))
    expect(screen.getByRole('button', { name: 'Mark Resolved' })).toBeDisabled()
  })

  it('confirmBlocked disables the confirm button; confirm calls onConfirm', () => {
    const p = base()
    const { rerender } = render(<CiBulkConfirmModal {...p} mode="resend" confirmBlocked />)
    expect(screen.getByRole('button', { name: 'Resend 2 emails' })).toBeDisabled()
    rerender(<CiBulkConfirmModal {...p} mode="resend" />)
    fireEvent.click(screen.getByRole('button', { name: 'Resend 2 emails' }))
    expect(p.onConfirm).toHaveBeenCalledTimes(1)
  })

  it('a server error is announced', () => {
    render(<CiBulkConfirmModal {...base()} mode="resolved" error="None of the selected incidents are unresolved." />)
    expect(screen.getByRole('alert')).toHaveTextContent('None of the selected incidents are unresolved.')
  })

  it('the review copy says a failed send stays in the review queue', () => {
    render(<CiBulkConfirmModal {...base()} mode="email_sent" />)
    expect(screen.getByText(/stays in Resolved & Pending Review/)).toBeInTheDocument()
  })
})

describe('CiBulkRecipientFields', () => {
  it('each box is labelled, with ids unique per instance', () => {
    const noop = () => {}
    render(<>
      <CiBulkRecipientFields to="a@x.com" cc="" bcc="" onTo={noop} onCc={noop} onBcc={noop} />
      <CiBulkRecipientFields to="b@x.com" cc="" bcc="" onTo={noop} onCc={noop} onBcc={noop} />
    </>)
    const tos = screen.getAllByLabelText('To (comma-separated)')
    expect(tos.map((t) => (t as HTMLTextAreaElement).value)).toEqual(['a@x.com', 'b@x.com'])
    expect(tos[0].id).not.toBe(tos[1].id)
    expect(screen.getAllByLabelText(/^CC/)).toHaveLength(2)
    expect(screen.getAllByLabelText(/^BCC/)).toHaveLength(2)
  })

  it('typing reports the new value', () => {
    const onCc = vi.fn()
    render(<CiBulkRecipientFields to="" cc="" bcc="" onTo={() => {}} onCc={onCc} onBcc={() => {}} />)
    fireEvent.change(screen.getByLabelText(/^CC/), { target: { value: 'c@x.com' } })
    expect(onCc).toHaveBeenCalledWith('c@x.com')
  })
})

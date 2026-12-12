import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import KeyboardShortcutLayer from '../KeyboardShortcutLayer'
import { dialog } from '@/__tests__/helpers/confirm-dialog'

afterEach(() => { cleanup(); vi.clearAllMocks() })

const handlers = () => ({
  onFocusRow: vi.fn(), onApprove: vi.fn(), onFlag: vi.fn(), onCancel: vi.fn(),
  onFocusSearch: vi.fn(), onToggleSelect: vi.fn(),
})
const renderLayer = (h: ReturnType<typeof handlers>, dialogOpen: boolean) => render(
  <>
    <KeyboardShortcutLayer enabled rowIds={['r1', 'r2']} focusedRowId="r1" {...h} />
    <button>outside</button>
    <ConfirmActionDialog
      open={dialogOpen} onOpenChange={() => {}} title="Delete this movement report?"
      description="This cannot be undone." confirmLabel="Delete" onConfirm={() => {}}
    />
  </>,
)
const KEYS = ['a', 'f', 'c', 'x', 'j', 'k', '/'] as const

describe('KeyboardShortcutLayer vs an open Radix dialog', () => {
  it('with no dialog open the row shortcuts still act on the focused row', () => {
    const h = handlers()
    renderLayer(h, false)
    fireEvent.keyDown(document.body, { key: 'a' })
    fireEvent.keyDown(document.body, { key: 'f' })
    fireEvent.keyDown(document.body, { key: 'c' })
    fireEvent.keyDown(document.body, { key: 'x' })
    expect(h.onApprove).toHaveBeenCalledWith('r1')
    expect(h.onFlag).toHaveBeenCalledWith('r1')
    expect(h.onCancel).toHaveBeenCalledWith('r1')
    expect(h.onToggleSelect).toHaveBeenCalledWith('r1')
  })

  it('while a confirm alertdialog is open no shortcut key reaches the list (focus on the dialog button)', async () => {
    const h = handlers()
    renderLayer(h, true)
    const cancel = within_dialog_cancel(await dialog())
    for (const key of KEYS) fireEvent.keyDown(cancel, { key })
    for (const key of KEYS) fireEvent.keyDown(document.body, { key })
    expect(h.onApprove).not.toHaveBeenCalled()
    expect(h.onFlag).not.toHaveBeenCalled()
    expect(h.onCancel).not.toHaveBeenCalled()
    expect(h.onToggleSelect).not.toHaveBeenCalled()
    expect(h.onFocusRow).not.toHaveBeenCalled()
    expect(h.onFocusSearch).not.toHaveBeenCalled()
  })

  it('resumes once the dialog is closed', async () => {
    const h = handlers()
    const { rerender } = renderLayer(h, true)
    await dialog()
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(h.onApprove).not.toHaveBeenCalled()
    rerender(
      <>
        <KeyboardShortcutLayer enabled rowIds={['r1', 'r2']} focusedRowId="r1" {...h} />
        <ConfirmActionDialog open={false} onOpenChange={() => {}} title="t" description="d" confirmLabel="Delete" onConfirm={() => {}} />
      </>,
    )
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(h.onApprove).toHaveBeenCalledWith('r1')
  })
})

function within_dialog_cancel(dlg: HTMLElement) {
  const btn = Array.from(dlg.querySelectorAll('button')).find((b) => b.textContent === 'Cancel')
  if (!btn) throw new Error('Cancel button not found')
  return btn
}

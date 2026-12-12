import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { useFoldShortcut } from '../useFoldShortcut'

const fold = vi.fn()
function Host({ enabled = true }: { enabled?: boolean }) { useFoldShortcut(fold, enabled); return <input aria-label="field" /> }
afterEach(() => { cleanup(); fold.mockClear(); document.body.innerHTML = '' })

describe('useFoldShortcut', () => {
  it('Alt+Shift+C folds (matched on code — ⌥ changes key on macOS)', () => {
    render(<Host />)
    fireEvent.keyDown(document, { code: 'KeyC', key: 'Ç', altKey: true, shiftKey: true })
    expect(fold).toHaveBeenCalledTimes(1)
  })
  it('ignores repeats, typing targets, other chords, and an open dialog', () => {
    const { getByLabelText } = render(<Host />)
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true, shiftKey: true, repeat: true })
    fireEvent.keyDown(getByLabelText('field'), { code: 'KeyC', altKey: true, shiftKey: true })
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true })
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true, shiftKey: true, metaKey: true })
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true, shiftKey: true, ctrlKey: true })
    const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.setAttribute('data-state', 'open'); document.body.appendChild(d)
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true, shiftKey: true })
    expect(fold).not.toHaveBeenCalled()
  })
  it('is blocked by an aria-modal element, an open alertdialog', () => {
    render(<Host />)
    const m = document.createElement('div'); m.setAttribute('aria-modal', 'true'); document.body.appendChild(m)
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true, shiftKey: true })
    expect(fold).not.toHaveBeenCalled()
    m.remove()
    const a = document.createElement('div'); a.setAttribute('role', 'alertdialog'); a.setAttribute('data-state', 'open'); document.body.appendChild(a)
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true, shiftKey: true })
    expect(fold).not.toHaveBeenCalled()
  })
  it('is NOT blocked by a non-modal role=dialog (PWA install banner)', () => {
    render(<Host />)
    const banner = document.createElement('div'); banner.setAttribute('role', 'dialog'); document.body.appendChild(banner)
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true, shiftKey: true })
    expect(fold).toHaveBeenCalledTimes(1)
  })
  it('rejects Ctrl+Alt+Shift+C', () => {
    render(<Host />)
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true, shiftKey: true, ctrlKey: true })
    expect(fold).not.toHaveBeenCalled()
  })
  it('does nothing when disabled (fewer than 2 groups)', () => {
    render(<Host enabled={false} />)
    fireEvent.keyDown(document, { code: 'KeyC', altKey: true, shiftKey: true })
    expect(fold).not.toHaveBeenCalled()
  })
})

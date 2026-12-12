// __tests__/components/admin/queue-page/KeyboardShortcutLayer.test.tsx
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent } from '@testing-library/react'
import KeyboardShortcutLayer from '@/components/admin/queue-page/KeyboardShortcutLayer'

afterEach(cleanup)

function setup() {
  const onFocusRow = vi.fn()
  render(
    <KeyboardShortcutLayer
      enabled
      rowIds={['a', 'b', 'c']}
      focusedRowId={'a'}
      onFocusRow={onFocusRow}
      onApprove={vi.fn()}
      onFlag={vi.fn()}
      onCancel={vi.fn()}
      onFocusSearch={vi.fn()}
    />,
  )
  return { onFocusRow }
}

describe('KeyboardShortcutLayer guards', () => {
  it('moves focus on a bare "j"', () => {
    const { onFocusRow } = setup()
    fireEvent.keyDown(window, { key: 'j' })
    expect(onFocusRow).toHaveBeenCalledWith('b')
  })

  it('ignores "j" when a modifier key is held (e.g. Cmd+J / Ctrl+J)', () => {
    const { onFocusRow } = setup()
    fireEvent.keyDown(window, { key: 'j', metaKey: true })
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'j', altKey: true })
    expect(onFocusRow).not.toHaveBeenCalled()
  })

  it('ignores shortcuts when focus is in a <select>', () => {
    const { onFocusRow } = setup()
    const sel = document.createElement('select')
    document.body.appendChild(sel)
    fireEvent.keyDown(sel, { key: 'j' })
    expect(onFocusRow).not.toHaveBeenCalled()
    sel.remove()
  })

  it('x calls onToggleSelect(focusedRowId) when a row is focused', () => {
    const onToggleSelect = vi.fn()
    render(
      <KeyboardShortcutLayer
        enabled
        rowIds={['a', 'b', 'c']}
        focusedRowId={'a'}
        onFocusRow={vi.fn()}
        onToggleSelect={onToggleSelect}
      />,
    )
    fireEvent.keyDown(window, { key: 'x' })
    expect(onToggleSelect).toHaveBeenCalledWith('a')
  })

  it('x is a no-op when onToggleSelect is not provided', () => {
    render(
      <KeyboardShortcutLayer
        enabled
        rowIds={['a', 'b', 'c']}
        focusedRowId={'a'}
        onFocusRow={vi.fn()}
      />,
    )
    expect(() => fireEvent.keyDown(window, { key: 'x' })).not.toThrow()
  })
})

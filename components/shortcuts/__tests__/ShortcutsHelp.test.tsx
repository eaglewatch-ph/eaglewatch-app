import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ShortcutsProvider, useShortcutSection } from '../ShortcutsContext'
import PageShortcutsChip from '../PageShortcutsChip'
import KeyboardShortcutLayer from '@/components/admin/queue-page/KeyboardShortcutLayer'

afterEach(() => cleanup())

function Map() {
  useShortcutSection({ title: 'Map', items: [{ keys: ['F'], label: 'Fit every pin in view' }] })
  return null
}

describe('shortcut help screen', () => {
  it('opens with ?, lists registered sections plus Anywhere, closes with Esc', () => {
    render(<ShortcutsProvider><Map /></ShortcutsProvider>)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.keyDown(window, { key: '?', shiftKey: true })
    const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' })
    expect(dialog.textContent).toContain('Fit every pin in view')
    expect(dialog.textContent).toContain('Anywhere')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('ignores ? typed into a field and ? with a modifier', () => {
    render(<ShortcutsProvider><input aria-label="note" /></ShortcutsProvider>)
    fireEvent.keyDown(screen.getByLabelText('note'), { key: '?' })
    fireEvent.keyDown(window, { key: '?', ctrlKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('drops a section when its surface unmounts', () => {
    const { rerender } = render(<ShortcutsProvider><Map /></ShortcutsProvider>)
    rerender(<ShortcutsProvider>{null}</ShortcutsProvider>)
    fireEvent.keyDown(window, { key: '?' })
    expect(screen.getByRole('dialog').textContent).not.toContain('Fit every pin in view')
  })

  it('lists the queue keys only while the queue layer is enabled, and j/k pause under it', async () => {
    const onFocusRow = vi.fn()
    const props = { rowIds: ['r1', 'r2'], focusedRowId: 'r1', onFocusRow }
    const { rerender } = render(<ShortcutsProvider><KeyboardShortcutLayer enabled={false} {...props} /></ShortcutsProvider>)
    fireEvent.keyDown(window, { key: '?' })
    expect(screen.getByRole('dialog').textContent).not.toContain('Next / previous row')
    fireEvent.keyDown(document, { key: 'Escape' })

    rerender(<ShortcutsProvider><KeyboardShortcutLayer enabled {...props} /></ShortcutsProvider>)
    fireEvent.keyDown(window, { key: '?' })
    expect(screen.getByRole('dialog').textContent).toContain('Next / previous row')
    // Help is modal: j must not move the list behind it.
    await act(async () => { fireEvent.keyDown(window, { key: 'j' }) })
    expect(onFocusRow).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.keyDown(window, { key: 'j' })
    expect(onFocusRow).toHaveBeenCalledWith('r2')
  })
})

function GlobalSearch() {
  useShortcutSection({ title: 'Search', order: 90, scope: 'global', items: [{ keys: ['⌘ K'], label: 'Search' }] })
  return null
}

describe('page shortcuts chip', () => {
  it('is absent when only global sections are registered', () => {
    render(<ShortcutsProvider><GlobalSearch /><PageShortcutsChip /></ShortcutsProvider>)
    expect(screen.queryByRole('button', { name: 'Keyboard shortcuts for this page' })).toBeNull()
  })

  it('appears with a page section, opens the help screen, and goes when the section unmounts', () => {
    const { rerender } = render(
      <ShortcutsProvider><GlobalSearch /><Map /><PageShortcutsChip /></ShortcutsProvider>,
    )
    const chip = screen.getByRole('button', { name: 'Keyboard shortcuts for this page' })
    expect(chip.getAttribute('aria-keyshortcuts')).toBe('?')
    expect(chip.className).toContain('hidden')
    expect(chip.className).toContain('md:inline-flex')
    fireEvent.click(chip)
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    rerender(<ShortcutsProvider><GlobalSearch /><PageShortcutsChip /></ShortcutsProvider>)
    expect(screen.queryByRole('button', { name: 'Keyboard shortcuts for this page' })).toBeNull()
  })
})

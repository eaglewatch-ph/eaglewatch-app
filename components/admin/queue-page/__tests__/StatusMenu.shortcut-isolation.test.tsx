/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import KeyboardShortcutLayer from '../KeyboardShortcutLayer'
import StatusInlineSelect from '../StatusInlineSelect'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import type { StatusTone } from '../tokens'

afterEach(() => { cleanup(); document.body.innerHTML = '' })

function setup() {
  const handlers = {
    onFocusRow: vi.fn(),
    onApprove: vi.fn(),
    onFlag: vi.fn(),
    onCancel: vi.fn(),
    onFocusSearch: vi.fn(),
    onToggleSelect: vi.fn(),
  }
  render(
    <ShortcutsProvider>
      <KeyboardShortcutLayer enabled rowIds={['A', 'B']} focusedRowId="A" {...handlers} />
      <StatusInlineSelect
        rowId="B"
        current="pending"
        allowedTargets={['approved', 'cancelled'] as StatusTone[]}
        requiresReason={new Set<StatusTone>()}
        optionalReason={new Set<StatusTone>()}
        onTransition={vi.fn(async () => ({ ok: true }))}
        onOpenReasonDialog={vi.fn()}
      />
    </ShortcutsProvider>,
  )
  const trigger = () => document.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement
  return { handlers, trigger }
}

describe('status menu vs. the queue shortcut layer', () => {
  it('keys typed inside an open status menu never reach the list shortcuts', async () => {
    const { handlers, trigger } = setup()
    trigger().focus()
    await userEvent.keyboard('{Enter}')
    expect(screen.getByRole('menu')).toBeInTheDocument()
    const item = screen.getAllByRole('menuitem')[0]
    expect(document.activeElement).toBe(item)
    for (const key of ['a', 'c', 'f', 'j', 'k', 'x', '/']) {
      fireEvent.keyDown(document.activeElement as Element, { key })
    }
    for (const spy of Object.values(handlers)) expect(spy).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeInTheDocument()
  })

  it('with the menu closed and focus on the trigger, `a` acts on the highlighted row (today\'s behaviour)', () => {
    const { handlers, trigger } = setup()
    trigger().focus()
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.keyDown(trigger(), { key: 'a' })
    expect(handlers.onApprove).toHaveBeenCalledWith('A')
  })
})

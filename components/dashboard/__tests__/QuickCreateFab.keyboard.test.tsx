/**
 * @vitest-environment jsdom
 */
// Keyboard contract for the mobile quick-create FAB menu: arrow/Home/End roving
// focus with wrap, Escape/Tab close and return focus to the FAB, items out of
// the tab order, aria-haspopup on the trigger, pointerdown-outside closes.

import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import QuickCreateFab from '../QuickCreateFab'
import type { AdminAccess } from '@/lib/dashboard/launchpad/types'

afterEach(() => { cleanup() })

const fullAccess: AdminAccess = { roles: ['super_admin'], isSuperAdmin: true, classifications: [] }

async function openMenu() {
  render(<QuickCreateFab access={fullAccess} />)
  const fab = screen.getByLabelText('Quick actions')
  fireEvent.click(fab)
  // The first item is focused in a microtask after the menu commits.
  await act(async () => { await Promise.resolve() })
  const items = screen.getAllByRole('menuitem')
  expect(items).toHaveLength(3)
  return { fab, items }
}

describe('<QuickCreateFab> keyboard', () => {
  it('FAB advertises a menu popup', () => {
    render(<QuickCreateFab access={fullAccess} />)
    expect(screen.getByLabelText('Quick actions')).toHaveAttribute('aria-haspopup', 'menu')
  })

  it('focuses the first item on open and keeps items out of the tab order', async () => {
    const { items } = await openMenu()
    expect(items[0]).toHaveFocus()
    for (const item of items) expect(item).toHaveAttribute('tabindex', '-1')
  })

  it('ArrowDown moves down and wraps; ArrowUp moves up and wraps', async () => {
    const { items } = await openMenu()
    const menu = screen.getByRole('menu')
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(items[1]).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(items[2]).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(items[0]).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(items[2]).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(items[1]).toHaveFocus()
  })

  it('End jumps to the last item and Home to the first', async () => {
    const { items } = await openMenu()
    const menu = screen.getByRole('menu')
    fireEvent.keyDown(menu, { key: 'End' })
    expect(items[2]).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(items[0]).toHaveFocus()
  })

  it('Escape closes the menu and returns focus to the FAB', async () => {
    const { fab } = await openMenu()
    fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(fab).toHaveFocus()
    expect(fab).toHaveAttribute('aria-expanded', 'false')
  })

  it('Tab closes the menu, returns focus to the FAB and is not left to the browser', async () => {
    const { fab } = await openMenu()
    // fireEvent returns false when the event was default-prevented.
    const notPrevented = fireEvent.keyDown(screen.getAllByRole('menuitem')[1], { key: 'Tab' })
    expect(notPrevented).toBe(false)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(fab).toHaveFocus()
  })

  it('handled arrow keys are default-prevented; other keys are not', async () => {
    await openMenu()
    const menu = screen.getByRole('menu')
    expect(fireEvent.keyDown(menu, { key: 'ArrowDown' })).toBe(false)
    expect(fireEvent.keyDown(menu, { key: 'a' })).toBe(true)
  })

  it('pointerdown outside closes the menu; pointerdown inside does not', async () => {
    await openMenu()
    fireEvent.pointerDown(screen.getAllByRole('menuitem')[0])
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})

/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const m = vi.hoisted(() => ({ help: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: m.push }), usePathname: () => '/dashboard' }))
vi.mock('../useCommandActions', () => ({ useCommandActions: () => ({ 'help.shortcuts': m.help }), useCommandAvailable: () => () => true }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn(async () => []) }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn(async () => []) }))

import { Command } from '@/components/ui/command'
import { CmdKProvider } from '../CmdKProvider'
import { CmdKResults } from '../CmdKResults'

beforeEach(() => {
  // cmdk scrolls the selected item into view; jsdom has no layout.
  Element.prototype.scrollIntoView = vi.fn()
  localStorage.clear(); m.help.mockClear(); m.push.mockClear()
})
afterEach(() => cleanup())

function ui(input: string) {
  return (
    <CmdKProvider userId="u1" entitySearch={false} pages={[]}
      commands={[
        { id: 'gm.file', label: 'File guard movement', kind: 'write', href: '/dashboard/movements/new' },
        { id: 'help.shortcuts', label: 'Keyboard shortcuts', kind: 'universal' },
        { id: 'auth.sign-out', label: 'Sign out', kind: 'account' },
      ]}>
      <Command shouldFilter={false}><CmdKResults input={input} commandMode /></Command>
    </CmdKProvider>
  )
}

describe('command mode filters by the text typed after ">"', () => {
  it('shows only the commands matching the input', () => {
    render(ui('keyboard'))
    expect(screen.getByText('Keyboard shortcuts')).toBeTruthy()
    expect(screen.queryByText('File guard movement')).toBeNull()
    expect(screen.queryByText('Sign out')).toBeNull()
    expect(screen.getByText('Commands')).toBeTruthy()
  })

  it('shows every command when nothing has been typed', () => {
    render(ui(''))
    expect(screen.getByText('Keyboard shortcuts')).toBeTruthy()
    expect(screen.getByText('File guard movement')).toBeTruthy()
    expect(screen.getByText('Sign out')).toBeTruthy()
    expect(screen.queryByText('No commands match.')).toBeNull()
  })

  it('says so, with no Commands heading, when nothing matches', () => {
    render(ui('zzzz'))
    expect(screen.getByText('No commands match.')).toBeTruthy()
    expect(screen.queryByText('Commands')).toBeNull()
    expect(screen.queryByText('Keyboard shortcuts')).toBeNull()
  })

  it('picking the filtered item runs the action bound to that id', async () => {
    render(ui('keyboard'))
    await act(async () => { fireEvent.click(screen.getByText('Keyboard shortcuts')) })
    expect(m.help).toHaveBeenCalledTimes(1)
    expect(m.push).not.toHaveBeenCalled()
  })
})

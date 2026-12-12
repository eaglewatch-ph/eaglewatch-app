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
import { useEffect } from 'react'
import { CmdKProvider, useCmdK } from '../CmdKProvider'
import { CmdKResults } from '../CmdKResults'
import { writeRecent } from '@/lib/cmdk/recents'

beforeEach(() => { localStorage.clear(); m.help.mockClear(); m.push.mockClear() })
afterEach(() => cleanup())

// Recents load when the palette opens (as in the app, where the results only
// render inside the open dialog), so open it first.
function OpenPalette() {
  const { setOpen } = useCmdK()
  useEffect(() => { setOpen(true) }, [setOpen])
  return null
}

function ui() {
  return (
    <CmdKProvider userId="u1" entitySearch={false}
      pages={[]} commands={[{ id: 'help.shortcuts', label: 'Keyboard shortcuts', kind: 'universal' }]}>
      <OpenPalette />
      <Command shouldFilter={false}><CmdKResults input="" commandMode={false} /></Command>
    </CmdKProvider>
  )
}

let consumerRenders = 0
function Consumer() {
  useCmdK()
  consumerRenders++
  return null
}

describe('stored recents stay out of the context until the palette opens', () => {
  // The provider wraps every dashboard page. A mount-time context change makes
  // React client-render every Suspense boundary still streaming below it,
  // leaving the server copy as duplicate DOM — so mounting must not change it.
  it('mounting with stored recents does not re-render consumers', () => {
    writeRecent('u1', { kind: 'command', id: 'help.shortcuts', timestamp: 1 })
    consumerRenders = 0
    render(
      <CmdKProvider userId="u1" entitySearch={false}
        pages={[]} commands={[{ id: 'help.shortcuts', label: 'Keyboard shortcuts', kind: 'universal' }]}>
        <Consumer />
      </CmdKProvider>,
    )
    expect(consumerRenders).toBe(1)
  })
})

describe('a recent command still runs after a storage round-trip', () => {
  it('Keyboard shortcuts from Recent calls its action', async () => {
    writeRecent('u1', { kind: 'command', id: 'help.shortcuts', timestamp: 1 })
    render(ui())
    const item = await screen.findByText('Keyboard shortcuts')
    await act(async () => { fireEvent.click(item) })
    expect(m.help).toHaveBeenCalledTimes(1)
    expect(m.push).not.toHaveBeenCalled()
  })
})

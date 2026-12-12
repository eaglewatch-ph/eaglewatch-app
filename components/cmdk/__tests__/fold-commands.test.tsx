/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, renderHook, screen } from '@testing-library/react'
import { ADMIN_COMMANDS } from '@/lib/cmdk/commands'

const st = vi.hoisted(() => ({ canCollapse: true, canExpand: false, groupCount: 3 }))
const acts = vi.hoisted(() => ({ collapseAll: vi.fn(), expandAll: vi.fn() }))
vi.mock('@/components/nav/NavGroupMemory', () => ({
  useNavGroupState: () => ({ ...st, savedLabels: [], persist: true }),
  useNavGroupMemory: () => acts,
}))
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn(async () => []) }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn(async () => []) }))
// useCommandActions reads the favourites context for the this-page commands.
vi.mock('@/components/nav/FavouritesProvider', () => ({ useOptionalFavourites: () => null }))
import { useCommandActions, useCommandAvailable } from '../useCommandActions'
import { Command } from '@/components/ui/command'
import { useEffect } from 'react'
import { CmdKProvider, useCmdK } from '../CmdKProvider'
import { CmdKResults } from '../CmdKResults'
import { writeRecent } from '@/lib/cmdk/recents'

beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); localStorage.clear(); st.canCollapse = true; st.canExpand = false; st.groupCount = 3 })
afterEach(() => cleanup())

describe('fold commands', () => {
  it('are universal registry entries (every role gets them)', () => {
    for (const id of ['nav.collapse-all', 'nav.expand-all']) {
      expect(ADMIN_COMMANDS.find((c) => c.id === id)?.kind).toBe('universal')
    }
  })
  it('all open lists only Collapse; all closed (but the current group) lists only Expand; neither under 2 groups', () => {
    const { result, rerender } = renderHook(() => useCommandAvailable())
    expect(result.current('nav.collapse-all')).toBe(true)
    expect(result.current('nav.expand-all')).toBe(false)
    st.canCollapse = false; st.canExpand = true; rerender()
    expect(result.current('nav.collapse-all')).toBe(false)
    expect(result.current('nav.expand-all')).toBe(true)
    st.groupCount = 1; rerender()
    expect(result.current('nav.collapse-all')).toBe(false)
    expect(result.current('nav.expand-all')).toBe(false)
    expect(result.current('help.shortcuts')).toBe(true)
  })
  it('partly open lists BOTH Collapse and Expand', () => {
    st.canCollapse = true; st.canExpand = true
    const { result } = renderHook(() => useCommandAvailable())
    expect(result.current('nav.collapse-all')).toBe(true)
    expect(result.current('nav.expand-all')).toBe(true)
  })
  it('bind to the memory actions', () => {
    const { result } = renderHook(() => useCommandActions())
    result.current['nav.collapse-all']()
    expect(acts.collapseAll).toHaveBeenCalled()
  })
})

// Recents load when the palette opens (as in the app, where the results only
// render inside the open dialog), so open it first.
function OpenPalette() {
  const { setOpen } = useCmdK()
  useEffect(() => { setOpen(true) }, [setOpen])
  return null
}

function ui(input = '', commandMode = false) {
  return (
    <CmdKProvider userId="u1" entitySearch={false} pages={[]}
      commands={ADMIN_COMMANDS.filter((c) => c.id.startsWith('nav.'))}>
      <OpenPalette />
      <Command shouldFilter={false}><CmdKResults input={input} commandMode={commandMode} /></Command>
    </CmdKProvider>
  )
}

describe('fold commands in the palette', () => {
  it('a recent fold command is hidden when it no longer applies', async () => {
    writeRecent('u1', { kind: 'command', id: 'nav.collapse-all', timestamp: 1 })
    st.canCollapse = false; st.canExpand = true
    render(ui())
    expect(screen.queryByText('Collapse all sidebar groups')).toBeNull()
    cleanup(); st.canCollapse = true; st.canExpand = false
    render(ui())
    expect(await screen.findByText('Collapse all sidebar groups')).toBeTruthy()
  })
  it('command mode lists only the applicable fold command', async () => {
    render(ui('', true))
    expect(await screen.findByText('Collapse all sidebar groups')).toBeTruthy()
    expect(screen.queryByText('Expand all sidebar groups')).toBeNull()
  })
})

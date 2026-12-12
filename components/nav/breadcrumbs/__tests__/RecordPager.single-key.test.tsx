/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { RecordPager } from '../RecordPager'
import { SingleKeyShortcutsProvider } from '@/components/shortcuts/SingleKeyShortcuts'
import { RECORD_LIST_STORAGE_KEY } from '@/lib/nav/record-pager'

const GM = '/dashboard/admin/deployment/guard-movement'
const push = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  usePathname: () => `${GM}/bbb`,
}))
vi.mock('@/lib/settings/single-key-shortcuts-actions', () => ({ saveSingleKeyShortcuts: async () => ({ ok: true }) }))

beforeEach(() => {
  push.mockClear()
  window.sessionStorage.setItem(
    RECORD_LIST_STORAGE_KEY,
    JSON.stringify({ pattern: `${GM}/[id]`, paths: [`${GM}/aaa`, `${GM}/bbb`, `${GM}/ccc`], sourceHref: GM, savedAt: Date.now() }),
  )
})
afterEach(() => { cleanup(); document.body.innerHTML = ''; window.sessionStorage.clear() })

describe('RecordPager with single-key shortcuts off', () => {
  it('[ and ] do nothing, the links still work, and the key hints are dropped', async () => {
    render(<SingleKeyShortcutsProvider ownerId="u1" persist initialEnabled={false}><RecordPager /></SingleKeyShortcutsProvider>)
    await screen.findByText('2 of 3')
    fireEvent.keyDown(window, { key: ']' })
    fireEvent.keyDown(window, { key: '[' })
    expect(push).not.toHaveBeenCalled()
    const next = screen.getByRole('link', { name: 'Next record' })
    expect(next.getAttribute('href')).toBe(`${GM}/ccc`)
    expect(next.hasAttribute('aria-keyshortcuts')).toBe(false)
    expect(next.getAttribute('title')).toBe('Next record')
  })

  it('with them on (the default) [ and ] step and the hints are there', async () => {
    render(<SingleKeyShortcutsProvider ownerId="u1" persist initialEnabled><RecordPager /></SingleKeyShortcutsProvider>)
    await screen.findByText('2 of 3')
    fireEvent.keyDown(window, { key: ']' })
    expect(push).toHaveBeenCalledWith(`${GM}/ccc`)
    expect(screen.getByRole('link', { name: 'Next record' }).getAttribute('aria-keyshortcuts')).toBe(']')
  })
})

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import TabNav, { type Tab } from '@/components/master-lists/TabNav'
import { TAP_MD } from '@/lib/ui/tap-target'

const TABS: Tab[] = [
  { id: 'a', label: 'Alpha' },
  { id: 'b', label: 'Beta', count: 3 },
  { id: 'c', label: 'Gamma' },
]

const scrollIntoView = vi.fn()
beforeEach(() => {
  scrollIntoView.mockClear()
  // jsdom does not implement scrollIntoView.
  ;(Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = scrollIntoView
})
afterEach(cleanup)

function setup(active = 'a', extra: Partial<React.ComponentProps<typeof TabNav>> = {}) {
  const onChange = vi.fn()
  const utils = render(<TabNav tabs={TABS} activeTab={active} onChange={onChange} {...extra} />)
  return { onChange, ...utils }
}

describe('TabNav semantics', () => {
  it('exposes a tablist of tabs with ids, aria-controls, aria-selected and roving tabindex', () => {
    setup('b')
    expect(screen.getByRole('tablist')).toBeTruthy()
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((t) => t.id)).toEqual(['tab-a', 'tab-b', 'tab-c'])
    expect(tabs.map((t) => t.getAttribute('aria-controls'))).toEqual(['panel-a', 'panel-b', 'panel-c'])
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1])
    for (const t of tabs) expect(t.getAttribute('type')).toBe('button')
  })

  it('falls back to the first tab being focusable when activeTab matches nothing', () => {
    setup('nope')
    expect(screen.getAllByRole('tab').map((t) => t.tabIndex)).toEqual([0, -1, -1])
  })

  it('renders an optional count as "Label (n)"', () => {
    setup()
    expect(screen.getByRole('tab', { name: 'Beta (3)' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Alpha' })).toBeTruthy()
  })

  it('click selects', () => {
    const { onChange } = setup()
    fireEvent.click(screen.getByRole('tab', { name: 'Gamma' }))
    expect(onChange).toHaveBeenCalledWith('c')
  })
})

describe('TabNav keyboard', () => {
  it('ArrowRight / ArrowLeft move focus and select, wrapping at both ends', () => {
    const { onChange } = setup('a')
    const [a, b, c] = screen.getAllByRole('tab')
    a.focus()
    fireEvent.keyDown(a, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith('b')
    expect(document.activeElement).toBe(b)
    fireEvent.keyDown(a, { key: 'ArrowLeft' })
    expect(onChange).toHaveBeenLastCalledWith('c')
    expect(document.activeElement).toBe(c)
  })

  it('Home and End jump to the first and last tab', () => {
    const { onChange } = setup('b')
    const [a, b, c] = screen.getAllByRole('tab')
    fireEvent.keyDown(b, { key: 'End' })
    expect(onChange).toHaveBeenLastCalledWith('c')
    expect(document.activeElement).toBe(c)
    fireEvent.keyDown(c, { key: 'Home' })
    expect(onChange).toHaveBeenLastCalledWith('a')
    expect(document.activeElement).toBe(a)
  })

  it('ignores other keys', () => {
    const { onChange } = setup('a')
    fireEvent.keyDown(screen.getAllByRole('tab')[0], { key: 'x' })
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('TabNav tap target', () => {
  it('every tab is a 44px touch target on a phone (V1: py-2.5 alone measured 42px)', () => {
    setup()
    for (const tab of screen.getAllByRole('tab')) {
      for (const cls of TAP_MD.split(' ')) expect(tab.classList.contains(cls)).toBe(true)
    }
  })
})

describe('TabNav sticky / scroll affordances', () => {
  it('is not sticky by default and sticks below the mobile top bar when asked', () => {
    const { unmount } = setup()
    expect(screen.getByRole('tablist').parentElement!.className).not.toMatch(/sticky/)
    unmount()
    setup('a', { sticky: true })
    const cls = screen.getByRole('tablist').parentElement!.className
    expect(cls).toMatch(/\bsticky\b/)
    // C-sticky: ShellTopBar is `sticky top-0 z-30 h-12` below md, so the strip
    // pins at top-12 there and at the viewport top from md up.
    expect(cls).toMatch(/(^|\s)top-12(\s|$)/)
    expect(cls).toMatch(/\bmd:top-0\b/)
    expect(cls).toMatch(/\bz-10\b/)
    expect(cls).toMatch(/\bbg-white\b/)
  })

  it('scrolls the newly active tab into view on change, but not on first paint', () => {
    const onChange = vi.fn()
    const { rerender } = render(<TabNav tabs={TABS} activeTab="a" onChange={onChange} />)
    expect(scrollIntoView).not.toHaveBeenCalled()
    rerender(<TabNav tabs={TABS} activeTab="c" onChange={onChange} />)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
  })

  it('shows the right-edge fade only while the strip overflows and is not at the end', () => {
    setup()
    const list = screen.getByRole('tablist')
    expect(document.querySelector('[data-tabnav-fade]')).toBeNull() // jsdom: 0 / 0, nothing overflows
    Object.defineProperty(list, 'scrollWidth', { configurable: true, value: 400 })
    Object.defineProperty(list, 'clientWidth', { configurable: true, value: 100 })
    list.scrollLeft = 0
    fireEvent.scroll(list)
    expect(document.querySelector('[data-tabnav-fade]')).not.toBeNull()
    list.scrollLeft = 300
    fireEvent.scroll(list)
    expect(document.querySelector('[data-tabnav-fade]')).toBeNull()
  })
})

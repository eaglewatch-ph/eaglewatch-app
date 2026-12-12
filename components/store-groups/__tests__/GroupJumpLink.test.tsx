import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import GroupsStrip from '../GroupsStrip'
import { ManpowerCollapseProvider, CollapsibleSA } from '@/components/reports/ManpowerCollapse'

const summary = {
  groups: 1, unnamed: 0, hiddenGroups: 0, vacantRelievers: 0,
  chips: [{ storeGroup: 7, label: 'Group 7 · Iloilo', saKey: 'e1', saLabel: 'Ana', named: true, vacant: false, hidden: false }],
}

const scrolled: string[] = []
beforeEach(() => {
  scrolled.length = 0
  // jsdom has no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this.id) })
})
afterEach(() => { window.history.replaceState(null, '', '/') })

function page(suffix: '' | '-m') {
  render(
    <ManpowerCollapseProvider allSaKeys={['e1']}>
      <GroupsStrip summary={summary} anchorSuffix={suffix} />
      <CollapsibleSA saKey="e1" saName="Ana" branchCount={1}>
        <div id={`group-7${suffix}`}>Group 7 header</div>
      </CollapsibleSA>
    </ManpowerCollapseProvider>,
  )
}

describe('GroupJumpLink (chip inside a collapsed SA)', () => {
  it.each(['', '-m'] as const)('opens the owner SA, then scrolls to #group-7%s and updates the hash', (suffix) => {
    page(suffix)
    expect(document.getElementById(`group-7${suffix}`)).toBeNull() // closed SA body is unmounted
    fireEvent.click(screen.getByRole('link', { name: /Group 7/ }))
    expect(document.getElementById(`group-7${suffix}`)).not.toBeNull()
    expect(scrolled).toEqual([`group-7${suffix}`])
    expect(window.location.hash).toBe(`#group-7${suffix}`)
  })
  it('an already-open SA stays open (never toggled shut) and is scrolled to', () => {
    page('')
    fireEvent.click(screen.getByRole('button', { name: /Ana/ })) // open it by hand
    fireEvent.click(screen.getByRole('link', { name: /Group 7/ }))
    expect(document.getElementById('group-7')).not.toBeNull()
    expect(scrolled).toEqual(['group-7'])
    fireEvent.click(screen.getByRole('link', { name: /Group 7/ })) // again: still open, scrolls again
    expect(document.getElementById('group-7')).not.toBeNull()
    expect(scrolled).toEqual(['group-7', 'group-7'])
  })
  it('keeps a real href so it works without JS, and leaves modified clicks to the browser', () => {
    page('')
    const link = screen.getByRole('link', { name: /Group 7/ })
    expect(link.getAttribute('href')).toBe('#group-7')
    fireEvent.click(link, { ctrlKey: true })
    expect(document.getElementById('group-7')).toBeNull()
    expect(scrolled).toEqual([])
  })
  // Fix round 1, item C4: a native hash jump moves focus to the target.
  it.each(['', '-m'] as const)('open-then-scroll path: focus lands on #group-7%s (tabindex=-1, no extra scroll)', (suffix) => {
    page(suffix)
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')
    fireEvent.click(screen.getByRole('link', { name: /Group 7/ }))
    const target = document.getElementById(`group-7${suffix}`)!
    expect(target.getAttribute('tabindex')).toBe('-1')
    expect(document.activeElement).toBe(target)
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    focusSpy.mockRestore()
  })
  it('already-open path: focus lands on the target too, every time', () => {
    page('')
    fireEvent.click(screen.getByRole('button', { name: /Ana/ }))
    const link = screen.getByRole('link', { name: /Group 7/ })
    link.focus()
    fireEvent.click(link)
    const target = document.getElementById('group-7')!
    expect(document.activeElement).toBe(target)
    link.focus()
    fireEvent.click(link)
    expect(document.activeElement).toBe(target)
  })
  it('an element that is already focusable keeps its own tabindex', () => {
    render(
      <ManpowerCollapseProvider allSaKeys={['e1']}>
        <GroupsStrip summary={summary} anchorSuffix="" />
        <CollapsibleSA saKey="e1" saName="Ana" branchCount={1}>
          <div id="group-7" tabIndex={0}>Group 7 header</div>
        </CollapsibleSA>
      </ManpowerCollapseProvider>,
    )
    fireEvent.click(screen.getByRole('link', { name: /Group 7/ }))
    expect(document.getElementById('group-7')!.getAttribute('tabindex')).toBe('0')
    expect(document.activeElement).toBe(document.getElementById('group-7'))
  })
  it('modified clicks leave focus alone', () => {
    page('')
    const link = screen.getByRole('link', { name: /Group 7/ })
    link.focus()
    fireEvent.click(link, { ctrlKey: true })
    expect(document.activeElement).toBe(link)
  })
})

// Task 16B: Master Lists › Stores has no collapsible SA sections, hence no ManpowerCollapseProvider.
describe('GroupJumpLink without a ManpowerCollapseProvider (Master Lists › Stores)', () => {
  function bare(suffix: '' | '-m') {
    render(
      <>
        <GroupsStrip summary={summary} anchorSuffix={suffix} />
        <div id={`group-7${suffix}`}>Group 7 header</div>
      </>,
    )
  }
  it.each(['', '-m'] as const)('does not throw, and scrolls to + focuses #group-7%s at once (every SA is open)', (suffix) => {
    bare(suffix)
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')
    fireEvent.click(screen.getByRole('link', { name: /Group 7/ }))
    const target = document.getElementById(`group-7${suffix}`)!
    expect(scrolled).toEqual([`group-7${suffix}`])
    expect(target.getAttribute('tabindex')).toBe('-1')
    expect(document.activeElement).toBe(target)
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    expect(window.location.hash).toBe(`#group-7${suffix}`)
    focusSpy.mockRestore()
  })
  it('jumps again on every click and leaves modified clicks to the browser', () => {
    bare('')
    const link = screen.getByRole('link', { name: /Group 7/ })
    fireEvent.click(link, { metaKey: true })
    expect(scrolled).toEqual([])
    fireEvent.click(link)
    fireEvent.click(link)
    expect(scrolled).toEqual(['group-7', 'group-7'])
  })
  it('a target that is not on the page is a no-op, not a throw', () => {
    render(<GroupsStrip summary={summary} anchorSuffix="" />)
    expect(() => fireEvent.click(screen.getByRole('link', { name: /Group 7/ }))).not.toThrow()
    expect(scrolled).toEqual([])
  })
})

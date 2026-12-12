import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const st = vi.hoisted(() => ({ canCollapse: true, groupCount: 3 }))
const acts = vi.hoisted(() => ({ collapseAll: vi.fn(), expandAll: vi.fn() }))
vi.mock('../NavGroupMemory', () => ({
  useNavGroupState: () => ({ ...st, savedLabels: [], persist: true }),
  useNavGroupMemory: () => acts,
}))
import FoldAllButton from '../FoldAllButton'
afterEach(() => { cleanup(); st.canCollapse = true; st.groupCount = 3; acts.collapseAll.mockClear(); acts.expandAll.mockClear() })

describe('FoldAllButton', () => {
  it('offers Collapse when something besides the current group is open', () => {
    render(<FoldAllButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all sidebar groups' }))
    expect(acts.collapseAll).toHaveBeenCalledTimes(1)
  })
  it('offers Expand otherwise', () => {
    st.canCollapse = false
    render(<FoldAllButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Expand all sidebar groups' }))
    expect(acts.expandAll).toHaveBeenCalledTimes(1)
  })
  it('names the shortcut in its tooltip and is desktop-only', () => {
    render(<FoldAllButton />)
    const b = screen.getByRole('button')
    expect(b.getAttribute('title')).toContain('Alt Shift C')
    expect(b.classList.contains('hidden')).toBe(true)
    expect(b.classList.contains('md:inline-flex')).toBe(true)
  })
  it('advertises its shortcut to assistive tech and its icon is gray-500 (contrast)', () => {
    render(<FoldAllButton />)
    const b = screen.getByRole('button')
    expect(b.getAttribute('aria-keyshortcuts')).toBe('Alt+Shift+C')
    expect(b.classList.contains('text-gray-500')).toBe(true)
    expect(b.classList.contains('text-gray-400')).toBe(false)
  })
  it('keeps a 24px desktop hit area (16px icon + md:p-1)', () => {
    render(<FoldAllButton />)
    expect(screen.getByRole('button').classList.contains('md:p-1')).toBe(true)
  })
  it('renders nothing for a viewer with fewer than 2 groups', () => {
    st.groupCount = 1
    const { container } = render(<FoldAllButton />)
    expect(container.innerHTML).toBe('')
  })
})

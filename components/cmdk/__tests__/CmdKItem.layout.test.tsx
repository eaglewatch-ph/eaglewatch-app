/**
 * @vitest-environment jsdom
 *
 * Phone layout of a palette row: the name keeps priority over the meta line.
 * jsdom cannot measure layout, so this asserts the classes that encode it.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/dashboard' }))

import { Command, CommandList } from '@/components/ui/command'
import { CmdKItem } from '../CmdKItem'
import type { PaletteItem } from '@/lib/cmdk/types'

beforeAll(() => { Element.prototype.scrollIntoView = vi.fn() })
afterEach(cleanup)

const item = (over: Partial<PaletteItem> = {}): PaletteItem =>
  ({ kind: 'employee', id: 'e1', label: 'E2E Palette Person', meta: 'E2E-PAL-0001 · E2E Palette McDo Branch', ...over }) as PaletteItem

function renderRow(i: PaletteItem, extra: Record<string, unknown> = {}) {
  return render(
    <Command shouldFilter={false}>
      <CommandList><CmdKItem item={i} onSelect={() => {}} {...extra} /></CommandList>
    </Command>,
  )
}

describe('CmdKItem layout', () => {
  it('keeps the label ahead of the meta: label keeps its content width (capped), meta gives way first', () => {
    renderRow(item())
    const label = screen.getByText('E2E Palette Person')
    const meta = screen.getByText('E2E-PAL-0001 · E2E Palette McDo Branch')
    expect(label.className).toContain('grow')
    expect(label.className).toContain('shrink-0')
    expect(label.className).toContain('min-w-0')
    expect(label.className).toContain('truncate')
    expect(label.className).toContain('max-w-[65%]')
    expect(label.className).not.toContain('min-w-[55%]')
    expect(meta.className).toContain('min-w-0')
    expect(meta.className).toContain('truncate')
    expect(meta.className).not.toContain('flex-1')
  })

  it('does not cap or pin the label width when there is no meta', () => {
    renderRow(item({ meta: undefined }))
    const label = screen.getByText('E2E Palette Person')
    expect(label.className).toContain('grow')
    expect(label.className).toContain('truncate')
    expect(label.className).not.toContain('max-w-')
    expect(label.className).not.toContain('shrink-0')
  })

  it('leaves the pin/star icon unshrinkable beside the label and meta', () => {
    const { container } = renderRow(item(), { pinId: 's1', pinned: true, onUnpin: () => {} })
    expect(container.querySelector('[data-pin-unpin-icon]')?.className).toContain('shrink-0')
  })
})

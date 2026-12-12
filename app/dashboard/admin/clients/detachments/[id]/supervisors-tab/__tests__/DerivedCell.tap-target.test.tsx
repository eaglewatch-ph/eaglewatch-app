import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import DerivedCell from '../DerivedCell'
import { TooltipProvider } from '@/components/ui/tooltip'

afterEach(cleanup)

const tokens = (el: Element) => el.className.split(/\s+/)

describe('DerivedCell tap target', () => {
  it('is 44px wide AND tall on a phone even when its display is a bare dash (it was 23x44), compact from md up', () => {
    render(
      <TooltipProvider>
        <DerivedCell display={<span>—</span>} tooltip="Shift not set — headcount can't be scoped." />
      </TooltipProvider>,
    )
    const btn = screen.getByRole('button', { name: "Shift not set — headcount can't be scoped." })
    for (const t of ['min-h-[44px]', 'min-w-[44px]', 'md:min-h-0', 'md:min-w-0']) expect(tokens(btn)).toContain(t)
  })
})

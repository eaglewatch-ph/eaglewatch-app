// components/sa-home/__tests__/HeadSaChip.test.tsx
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { HeadSaChip } from '../HeadSaChip'

afterEach(cleanup)

describe('HeadSaChip', () => {
  it('renders nothing for no head clients', () => {
    const { container } = render(<HeadSaChip clientNames={[]} />)
    expect(container.innerHTML).toBe('')
  })

  it('renders "Head SA · <client>" as a plain span (no live region)', () => {
    const { container } = render(<HeadSaChip clientNames={['Planet Sports']} />)
    const chip = screen.getByText('Head SA · Planet Sports')
    expect(chip.tagName).toBe('SPAN')
    expect(container.querySelector('[role],[aria-live]')).toBeNull()
  })

  it('renders one chip per client', () => {
    render(<HeadSaChip clientNames={['McDonalds', 'Planet Sports']} />)
    expect(screen.getByText('Head SA · McDonalds')).toBeTruthy()
    expect(screen.getByText('Head SA · Planet Sports')).toBeTruthy()
  })

  it("renders the active chip without a title or grey styling", () => {
    render(<HeadSaChip clientNames={["Planet Sports"]} />)
    const chip = screen.getByText("Head SA · Planet Sports")
    expect(chip.getAttribute("title")).toBeNull()
    expect(chip.className).toContain("indigo")
  })

  it("renders the inactive variant greyed with the no-effect title", () => {
    render(<HeadSaChip clientNames={["Planet Sports"]} inactive />)
    const chip = screen.getByText("Head SA · Planet Sports")
    expect(chip.getAttribute("title")).toBe("Not active — no effect")
    expect(chip.className).toContain("gray")
    expect(chip.className).not.toContain("indigo")
  })
})

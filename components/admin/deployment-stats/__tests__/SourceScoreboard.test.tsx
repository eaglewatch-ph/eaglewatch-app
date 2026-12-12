/** @vitest-environment jsdom */
// The filter chips explain themselves on a tap (the ⓘ), not only through a hover title; the pills inside carry no title.
import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SourceScoreboard, type ScoreboardItem } from '../SourceScoreboard'

const ITEMS: ScoreboardItem[] = [
  { key: 'app', label: 'App', desc: 'Computed by the app from live data.', tone: 'indigo', count: 12 },
  { key: 'manual', label: 'Manual', desc: 'Typed in by hand in Manual Entry.', tone: 'amber', count: 3 },
]

function setup(onToggle?: (key: string) => void) {
  return render(
    <SourceScoreboard
      intro="How each row is filled:"
      items={ITEMS}
      active={null}
      onToggle={onToggle}
      explainLabel="What the row labels mean"
      explainContentLabel="Row labels"
    />,
  )
}

describe('SourceScoreboard', () => {
  it('the ⓘ opens every label with its description on a tap', async () => {
    const user = userEvent.setup()
    setup(vi.fn())
    await user.click(screen.getByRole('button', { name: 'What the row labels mean' }))
    const panel = await screen.findByRole('dialog', { name: 'Row labels' })
    expect(within(panel).getByText(/Computed by the app from live data\./)).toBeInTheDocument()
    expect(within(panel).getByText(/Typed in by hand in Manual Entry\./)).toBeInTheDocument()
  })

  it('the pills carry no title of their own; the filter button keeps one only as a redundant extra', () => {
    const { container } = setup(vi.fn())
    const titled = Array.from(container.querySelectorAll('[title]'))
    expect(titled.every((el) => el.tagName === 'BUTTON')).toBe(true)
    expect(container.querySelector('span[class*="rounded-full"][title]')).toBeNull()
  })

  // F3: the ⓘ must wrap WITH the chips. A sibling of the chip group sat alone on its own line at 390px, because a
  // group that has wrapped fills the row; as the group's last item it follows the last chip.
  it('the ⓘ is the last item of the chip group, so it sits inline after the last chip', () => {
    setup(vi.fn())
    const group = screen.getByRole('group', { name: 'How each row is filled:' })
    const info = within(group).getByRole('button', { name: 'What the row labels mean' })
    expect(group.lastElementChild).toBe(info)
    expect(group.parentElement!.querySelectorAll('button[aria-label="What the row labels mean"]')).toHaveLength(1)
  })

  it('a click on a chip still filters', async () => {
    const user = userEvent.setup()
    const onToggle = vi.fn()
    setup(onToggle)
    await user.click(screen.getByRole('button', { name: /^Manual\s*3$/ }))
    expect(onToggle).toHaveBeenCalledWith('manual')
  })
})

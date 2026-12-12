import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react'
import TravelTimePair from '@/components/TravelTimePair'

afterEach(cleanup)

function posted(name: string): string {
  return (document.querySelector(`input[name="${name}"]`) as HTMLInputElement).value
}
const to = () => posted('travel_time_to_detachment')
const home = () => posted('travel_time_home')

function tickSame() {
  fireEvent.click(screen.getByLabelText(/same time/i))
}

function pick(label: 'Going to Detachment' | 'Going back Home', chip: string) {
  // Each picker renders its own chip row; scope the click to the right group.
  const group = screen.getByRole('group', { name: new RegExp(label, 'i') })
  fireEvent.click(within(group).getByRole('button', { name: chip }))
}

function renderPair(props: Partial<React.ComponentProps<typeof TravelTimePair>> = {}) {
  return render(
    <TravelTimePair
      toName="travel_time_to_detachment"
      homeName="travel_time_home"
      required
      {...props}
    />,
  )
}

describe('TravelTimePair — the "same time" shortcut', () => {
  it('starts unticked, so the two legs stay independent by default', () => {
    renderPair({ toDefault: '40 mins', homeDefault: '55 mins' })
    expect(screen.getByLabelText(/same time/i)).not.toBeChecked()
    expect(to()).toBe('40 mins')
    expect(home()).toBe('55 mins')
  })

  it('mirrors the outbound leg once ticked', () => {
    renderPair({ toDefault: '40 mins', homeDefault: '55 mins' })
    tickSame()
    expect(home()).toBe('40 mins')
  })

  it('keeps following later changes to the outbound leg', () => {
    renderPair({ toDefault: '40 mins' })
    tickSame()
    pick('Going to Detachment', '1h 30m')
    expect(to()).toBe('90 mins')
    expect(home()).toBe('90 mins')
  })

  it('unticking restores exactly what the return leg had before', () => {
    // The whole point of mirroring at the POSTED value rather than by
    // overwriting state: a mis-tick must be losslessly undoable.
    renderPair({ toDefault: '40 mins', homeDefault: '55 mins' })
    tickSame()
    pick('Going to Detachment', '2h')
    expect(home()).toBe('120 mins')
    tickSame()
    expect(home()).toBe('55 mins')
    expect(to()).toBe('120 mins')
  })

  it('mirrors empty when the outbound leg has no answer yet', () => {
    renderPair()
    tickSame()
    expect(home()).toBe('')
    expect(screen.getByText(/pick that one first/i)).toBeInTheDocument()
  })

  it('hides the return leg controls while mirroring', () => {
    renderPair({ toDefault: '40 mins' })
    const before = screen.getAllByLabelText('Hours').length
    tickSame()
    expect(screen.getAllByLabelText('Hours').length).toBe(before - 1)
    expect(screen.getByText(/Same as going to detachment/)).toBeInTheDocument()
  })
})

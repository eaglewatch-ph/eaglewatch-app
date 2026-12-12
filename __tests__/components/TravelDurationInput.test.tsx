import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import TravelDurationInput from '@/components/TravelDurationInput'

afterEach(cleanup)

// The hidden field is what the server action actually receives — it is the
// component's whole contract, so every assertion reads it.
function posted(name = 'travel_time'): string {
  const el = document.querySelector(`input[name="${name}"]`) as HTMLInputElement
  return el.value
}

function setSelect(label: 'Hours' | 'Minutes', value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

describe('TravelDurationInput — what reaches the server', () => {
  it('posts the canonical "NN mins" form for a quick pick', () => {
    render(<TravelDurationInput name="travel_time" />)
    fireEvent.click(screen.getByRole('button', { name: '1h 30m' }))
    expect(posted()).toBe('90 mins')
  })

  it('posts nothing until something is picked', () => {
    render(<TravelDurationInput name="travel_time" />)
    expect(posted()).toBe('')
  })

  it('combines the two selects', () => {
    render(<TravelDurationInput name="travel_time" />)
    setSelect('Hours', '2')
    setSelect('Minutes', '15')
    expect(posted()).toBe('135 mins')
  })

  it('required: 0h 0m is no answer, so the browser blocks the submit', () => {
    render(<TravelDurationInput name="travel_time" defaultValue="45 mins" required />)
    expect(posted()).toBe('45 mins')
    setSelect('Minutes', '0')
    expect(posted()).toBe('')
  })
})

describe('TravelDurationInput — legacy values', () => {
  it('seeds from a legacy decimal and normalises it', () => {
    render(<TravelDurationInput name="travel_time" defaultValue="30.0" />)
    expect(posted()).toBe('30 mins')
  })

  it('preserves an off-step remainder rather than rounding a claim', () => {
    // "0.6" parses to 36 min — not a multiple of 5, so the minute select has to
    // offer 36 or an untouched save would silently shave the claim to 35.
    render(<TravelDurationInput name="travel_time" defaultValue="0.6" />)
    expect(posted()).toBe('36 mins')
    expect(screen.getByLabelText('Minutes')).toHaveValue('36')
  })

  it('surfaces text the parser cannot read', () => {
    render(<TravelDurationInput name="travel_time" defaultValue="malapit lang" />)
    expect(screen.getByText(/Previously recorded as/)).toHaveTextContent('malapit lang')
  })

  it('required: an unreadable value posts empty so the browser blocks the submit', () => {
    render(<TravelDurationInput name="travel_time" defaultValue="malapit lang" required />)
    expect(posted()).toBe('')
    expect(document.querySelector('input[name="travel_time"]')).toBeRequired()
  })

  it('optional: an unreadable value is passed through untouched (no silent wipe)', () => {
    // The admin employee form saves every tab at once; an admin editing the
    // Assignment tab must not blank a claim they never looked at.
    render(<TravelDurationInput name="travel_time" defaultValue="malapit lang" />)
    expect(posted()).toBe('malapit lang')
  })

  it('optional: picking a duration replaces the unreadable value', () => {
    render(<TravelDurationInput name="travel_time" defaultValue="malapit lang" />)
    fireEvent.click(screen.getByRole('button', { name: '30m' }))
    expect(posted()).toBe('30 mins')
  })

  // Reviewer-flagged: a one-way "touched" latch meant picking a value and then
  // undoing it back to 0h 0m posted '' — which `pickPresent` writes as NULL,
  // wiping a stored claim the admin never meant to delete.
  it('optional: undoing a pick back to 0h 0m restores the preserved value', () => {
    render(<TravelDurationInput name="travel_time" defaultValue="malapit lang" />)
    fireEvent.click(screen.getByRole('button', { name: '15m' }))
    expect(posted()).toBe('15 mins')
    setSelect('Minutes', '0')
    expect(posted()).toBe('malapit lang')
  })

  it('optional: undoing a pick on a READABLE value restores it too', () => {
    // Same hazard, second path: landing on 0h 0m while fiddling must not
    // delete a perfectly good stored claim.
    render(<TravelDurationInput name="travel_time" defaultValue="30.0" />)
    fireEvent.click(screen.getByRole('button', { name: '2h' }))
    expect(posted()).toBe('120 mins')
    setSelect('Hours', '0')
    expect(posted()).toBe('30.0')  // server canonicalises this to "30 mins"
  })

  it('optional: a field with nothing stored still posts empty at 0h 0m', () => {
    render(<TravelDurationInput name="travel_time" />)
    fireEvent.click(screen.getByRole('button', { name: '15m' }))
    setSelect('Minutes', '0')
    expect(posted()).toBe('')
  })
})

describe('TravelDurationInput — clearing', () => {
  it('offers an explicit Clear only where the field is optional', () => {
    const { unmount } = render(<TravelDurationInput name="travel_time" defaultValue="45 mins" />)
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument()
    unmount()
    render(<TravelDurationInput name="travel_time" defaultValue="45 mins" required />)
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
  })

  it('hides Clear when there is nothing to clear', () => {
    render(<TravelDurationInput name="travel_time" />)
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
  })

  it('Clear empties the field — including a preserved unreadable value', () => {
    render(<TravelDurationInput name="travel_time" defaultValue="malapit lang" />)
    expect(posted()).toBe('malapit lang')
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(posted()).toBe('')
    expect(screen.queryByText(/Previously recorded as/)).toBeNull()
  })

  it('picking again after Clear re-arms the field', () => {
    render(<TravelDurationInput name="travel_time" defaultValue="45 mins" />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(posted()).toBe('')
    fireEvent.click(screen.getByRole('button', { name: '1h' }))
    expect(posted()).toBe('60 mins')
  })
})

describe('TravelDurationInput — affordances', () => {
  it('marks the active quick pick with aria-pressed', () => {
    render(<TravelDurationInput name="travel_time" defaultValue="60 mins" />)
    expect(screen.getByRole('button', { name: '1h' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '30m' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('never reveals the resulting A–F grade', () => {
    // Guards fill this in themselves; showing the band would hand them the
    // scoring rule they are being measured against.
    const { container } = render(<TravelDurationInput name="travel_time" defaultValue="30 mins" />)
    expect(container.textContent).not.toMatch(/\bgrade\b/i)
    expect(container.textContent).not.toMatch(/\bband\b/i)
  })

  it('omits its own label when the caller supplies one', () => {
    render(<TravelDurationInput name="travel_time" label={null} />)
    expect(screen.queryByText('Travel time')).toBeNull()
  })
})

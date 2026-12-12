import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { Users } from 'lucide-react'
import { StatTile } from '@/components/reports/StatTile'

describe('<StatTile>', () => {
  it('renders no sparkline when spark is omitted', () => {
    const { container } = render(<StatTile icon={Users} label="Net relievers" value={12} />)
    expect(container.querySelector('[data-testid="trend-sparkline"]')).toBeNull()
  })

  it('renders a sparkline when spark has ≥3 points', () => {
    const { container } = render(
      <StatTile icon={Users} label="Net relievers" value={12} spark={[10, 11, 12, 12]} />,
    )
    expect(container.querySelector('[data-testid="trend-sparkline"]')).not.toBeNull()
  })

  it('renders no sparkline wrapper when spark has <3 non-null points', () => {
    const { container } = render(
      <StatTile icon={Users} label="Net relievers" value={12} spark={[10, null, 12]} />,
    )
    expect(container.querySelector('[data-testid="trend-sparkline"]')).toBeNull()
  })
})

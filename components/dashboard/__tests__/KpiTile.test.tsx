// components/dashboard/__tests__/KpiTile.test.tsx
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Users } from 'lucide-react'
import { KpiTile } from '@/components/dashboard/KpiTile'

describe('<KpiTile>', () => {
  it('renders a string icon as text (emoji back-compat)', () => {
    render(<KpiTile label="Active workforce" value={42} icon="👥" href="/x" />)
    expect(screen.getByText('👥')).toBeInTheDocument()
  })

  it('renders a LucideIcon component as an inline svg', () => {
    const { container } = render(<KpiTile label="Active workforce" value={42} icon={Users} href="/x" />)
    expect(container.querySelector('svg')).not.toBeNull()
  })
})

describe('<KpiTile> text size and the source pill', () => {
  it('label and trend are 12px (text-xs), never 10px', () => {
    const { container } = render(<KpiTile label="Net movement" value={5} icon={Users} href="/x" trend={{ text: 'up 2 on last week', tone: 'good' }} />)
    expect(container.innerHTML).not.toMatch(/text-\[(9|10|11)px\]/)
    expect(screen.getByText('up 2 on last week').className).toContain('text-xs')
    expect(screen.getByRole('link', { name: 'Net movement' }).closest('div[class*="text-xs"]')).not.toBeNull()
  })

  it('the source pill is 12px and carries no hover-only title; its explanation opens on a tap', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <KpiTile label="Net movement" value={5} icon={Users} href="/x" badge={{ label: 'App', desc: 'Computed by the app from live data.', tone: 'indigo' }} />,
    )
    const pill = screen.getByText('App')
    expect(pill.className).toContain('text-xs')
    expect(container.querySelector('[title]')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'App — what this label means' }))
    expect(await screen.findByText('Computed by the app from live data.')).toBeInTheDocument()
  })

  it('a badge with no description is just the pill', () => {
    render(<KpiTile label="Net movement" value={5} icon={Users} href="/x" badge={{ label: 'App', desc: '', tone: 'indigo' }} />)
    expect(screen.getByText('App')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /what this label means/ })).toBeNull()
  })
})

// The gap-breaking sparkline is opt-in: the admin dashboard's tiles keep one joined line, the Statistics
// Overview tiles (sparklineBreakAtNulls) leave a gap for an awaiting-import day.
describe('<KpiTile> sparklineBreakAtNulls', () => {
  const pts = [1, null, 3, 4]
  it('off by default: one polyline joins the points across the null', () => {
    render(<KpiTile label="Net" value={1} icon={Users} href="/x" sparkline={pts} />)
    const svg = screen.getByTestId('trend-sparkline')
    expect(svg.querySelectorAll('polyline')).toHaveLength(1)
    expect(svg.querySelectorAll('[data-testid="trend-sparkline-dot"]')).toHaveLength(0)
  })

  it('opted in: the lone first day is a dot and no line crosses the gap', () => {
    render(<KpiTile label="Net" value={1} icon={Users} href="/x" sparkline={pts} sparklineBreakAtNulls />)
    const svg = screen.getByTestId('trend-sparkline')
    expect(svg.querySelectorAll('[data-testid="trend-sparkline-dot"]')).toHaveLength(1)
    expect(svg.querySelectorAll('[data-testid="trend-sparkline-segment"]')).toHaveLength(1)
  })
})

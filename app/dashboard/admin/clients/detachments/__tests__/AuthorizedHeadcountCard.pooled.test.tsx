import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { AuthorizedHeadcountCard, GuardsTodayCard } from '../detachment-stat-cards'

const idof = { ds: 2, ns: 1, dsAug: 0, nsAug: 0, validUntil: null }

describe('AuthorizedHeadcountCard', () => {
  it('a sub shows its own posts plus "Pooled with <main>" and no staffing verdict', () => {
    render(<AuthorizedHeadcountCard idof={idof} onDutyCount={0} pooledWith="Main Office Store" health="pooled" />)
    expect(screen.getByText('Total')).toBeTruthy()
    expect(screen.getByText(/Pooled with Main Office Store/)).toBeTruthy()
    expect(screen.getByText(/staffing verdict is on the main detachment/)).toBeTruthy()
    expect(screen.queryByText(/lacking/)).toBeNull()
    expect(screen.queryByText(/fully manned/)).toBeNull()
  })

  it('a pooled sub ignores a coloured health: the card takes the pooled tint, not red', () => {
    const { container } = render(<AuthorizedHeadcountCard idof={idof} onDutyCount={0} pooledWith="M" health="red" />)
    const card = container.firstElementChild as HTMLElement
    expect(card.style.backgroundColor).toBe('rgb(238, 242, 255)') // HEALTH_TINT.pooled #eef2ff
  })

  it('an unpooled card keeps its verdict line', () => {
    render(<AuthorizedHeadcountCard idof={idof} onDutyCount={1} />)
    expect(screen.getByText(/1 on duty · 2 lacking/)).toBeTruthy()
    expect(screen.queryByText(/Pooled with/)).toBeNull()
  })

  it('appends the incoming count to the on-duty line when above zero', () => {
    render(<AuthorizedHeadcountCard idof={idof} onDutyCount={3} incoming={2} />)
    expect(screen.getByText(/3 on duty · fully manned · incoming 2/)).toBeTruthy()
  })

  it('shows no incoming text when it is zero or absent', () => {
    render(<AuthorizedHeadcountCard idof={idof} onDutyCount={3} incoming={0} />)
    expect(screen.queryByText(/incoming/)).toBeNull()
  })
})

describe('AuthorizedHeadcountCard — pooled health without a main name (command drawer, until it is wired)', () => {
  it('health "pooled" alone is treated as pooled: pooled tint, no verdict, generic main wording', () => {
    const { container } = render(<AuthorizedHeadcountCard idof={idof} onDutyCount={0} health="pooled" />)
    expect((container.firstElementChild as HTMLElement).style.backgroundColor).toBe('rgb(238, 242, 255)')
    expect(screen.getByText(/Pooled with its main detachment/)).toBeTruthy()
    expect(screen.queryByText(/lacking/)).toBeNull()
  })
})

describe('AuthorizedHeadcountCard — pool label on a main', () => {
  it('shows "Pool: main + N sub" and keeps the pool verdict line', () => {
    render(<AuthorizedHeadcountCard idof={idof} onDutyCount={2} poolLabel="Pool: main + 1 sub" />)
    expect(screen.getByText('Pool: main + 1 sub')).toBeTruthy()
    expect(screen.getByText(/2 on duty · 1 lacking/)).toBeTruthy()
  })

  it('shows no pool line when there is none', () => {
    render(<AuthorizedHeadcountCard idof={idof} onDutyCount={2} />)
    expect(screen.queryByText(/Pool:/)).toBeNull()
  })

  it('shows the pool label even with no IDOF on file', () => {
    render(<AuthorizedHeadcountCard idof={null} onDutyCount={0} poolLabel="Pool: main + 1 sub" />)
    expect(screen.getByText('Pool: main + 1 sub')).toBeTruthy()
    expect(screen.getByText('No IDOF on file')).toBeTruthy()
  })
})

describe('GuardsTodayCard — incoming (D4)', () => {
  it('shows an Incoming count next to On duty when above zero', () => {
    render(<GuardsTodayCard rosterCounts={{ on_duty: 4, incoming: 2, leave: 1, awol: 0 }} />)
    expect(screen.getByText('Incoming')).toBeTruthy()
    expect(screen.getByText('2')).toBeTruthy()
  })

  it('says "This detachment only" on a main with subs, and nothing otherwise', () => {
    const { rerender } = render(<GuardsTodayCard rosterCounts={{ on_duty: 4, leave: 0, awol: 0 }} thisDetachmentOnly />)
    expect(screen.getByText('This detachment only')).toBeTruthy()
    rerender(<GuardsTodayCard rosterCounts={{ on_duty: 4, leave: 0, awol: 0 }} />)
    expect(screen.queryByText('This detachment only')).toBeNull()
  })

  it('shows no Incoming column when there are none', () => {
    render(<GuardsTodayCard rosterCounts={{ on_duty: 4, incoming: 0, leave: 1, awol: 0 }} />)
    expect(screen.queryByText('Incoming')).toBeNull()
  })
})

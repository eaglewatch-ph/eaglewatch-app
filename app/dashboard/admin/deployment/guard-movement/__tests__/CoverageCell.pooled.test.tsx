import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import CoverageCell from '../CoverageCell'
import RelieverCoverageCell, { relieverPillText } from '../RelieverCoverageCell'
import type { PoolFigures } from '@/lib/demand/relievers'

function figures(over: Partial<PoolFigures> = {}): PoolFigures {
  return {
    k: 4, onDuty: 9, incoming: 0, neededTodayRegular: 8, augToday: 0, neededToday: 8, regularGap: 1, cushion: 1,
    regRelieverFrac: 2, redRelieverFrac: 0, relieverDemandFrac: 2, relieversNeeded: 2, lackingRelievers: 1,
    status: 'LACKING', requiredRegularWeek: 8, todayRed: 0, mddbdo: 3.2, mddbdoState: 'compliant',
    ...over,
  }
}

describe('CoverageCell — pooled target (admin pages)', () => {
  it('labels a sub target with its pool and shows the pool figures', () => {
    render(<CoverageCell relievers={figures()} pooledWith="Main" />)
    expect(screen.getByText(/Pool · Main/)).toBeInTheDocument()
    expect(screen.getByTestId('reliever-count')).toHaveTextContent('1 / 2')
  })

  it('shows no pool label when the detachment is not pooled', () => {
    render(<CoverageCell relievers={figures()} pooledWith={null} />)
    expect(screen.queryByText(/Pool ·/)).toBeNull()
  })

  it('no longer shows the Short / Covered badge', () => {
    render(<CoverageCell relievers={figures()} />)
    expect(screen.queryByText(/Short/)).toBeNull()
    expect(screen.queryByText(/Covered/)).toBeNull()
  })
})

describe('CoverageCell — blank reasons (Out Guards only)', () => {
  it('stays blank without explainBlank (Queue / Borrowed rows the page never computed)', () => {
    const { container } = render(<CoverageCell relievers={null} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('says why there is no coverage when the guard has no detachment', () => {
    render(<CoverageCell relievers={null} explainBlank hasDetachment={false} />)
    expect(screen.getByText('No detachment assigned, so no coverage figures')).toBeInTheDocument()
  })

  it('says there is no IDOF plan when the post has no demand', () => {
    render(<CoverageCell relievers={figures({ requiredRegularWeek: 0 })} explainBlank />)
    expect(screen.getByText('No staffing plan (IDOF) for this post, so no coverage figures')).toBeInTheDocument()
  })
})

describe('RelieverCoverageCell — PoolFigures', () => {
  it('renders Relievers, MDDBDO against the target, the ? help and a Lacking pill', () => {
    render(<RelieverCoverageCell result={figures()} />)
    expect(screen.getByText('Relievers:')).toBeInTheDocument()
    expect(screen.getByTestId('reliever-count')).toHaveTextContent('1 / 2')
    expect(screen.getByTestId('mddbdo-value')).toHaveTextContent('3.2 / 4')
    expect(screen.getByRole('button', { name: /What MDDBDO means/ })).toHaveAttribute('title', "Guards per reliever at this post, against the post's target")
    expect(screen.getByTestId('reliever-pill')).toHaveTextContent('Lacking - 1')
  })

  it('shows Excess - N as relievers on hand minus relievers needed (a wrong subtraction would show 37 or 32)', () => {
    render(<RelieverCoverageCell result={figures({ status: 'EXCESS', cushion: 37, relieversNeeded: 32, lackingRelievers: 0 })} />)
    expect(screen.getByTestId('reliever-pill')).toHaveTextContent('Excess - 5')
  })

  it('shows Lacking - N from lackingRelievers, not from the raw counts', () => {
    expect(relieverPillText(figures({ status: 'LACKING', cushion: 3, relieversNeeded: 4, lackingRelievers: 1 }))).toBe('Lacking - 1')
  })

  it('shows plain Complete with no number', () => {
    expect(relieverPillText(figures({ status: 'COMPLETE', cushion: 2, relieversNeeded: 2, lackingRelievers: 0 }))).toBe('Complete')
  })

  it('reads Lacking when the regular guards are short even though no relievers are needed (not Complete)', () => {
    const short = figures({ status: 'COMPLETE', regularGap: -1, cushion: 0, relieversNeeded: 0, lackingRelievers: 0 })
    expect(relieverPillText(short)).toBe('Lacking')
    render(<CoverageCell relievers={short} />)
    expect(screen.getByTestId('reliever-pill')).toHaveTextContent('Lacking')
    expect(screen.getByTestId('reliever-pill').className).toMatch(/red/)
  })

  it('renders nothing without a ratio or without required regular guards', () => {
    const a = render(<RelieverCoverageCell result={figures({ k: null })} />)
    expect(a.container).toBeEmptyDOMElement()
    const b = render(<RelieverCoverageCell result={figures({ requiredRegularWeek: 0 })} />)
    expect(b.container).toBeEmptyDOMElement()
  })
})

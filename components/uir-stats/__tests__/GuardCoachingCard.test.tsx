import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import GuardCoachingCard from '../GuardCoachingCard'

const full = {
  categories: { taglish_translation: 6, grammar: 3 },
  monthlyTrend: [{ month: '2026-08', checked: 3, proposed: 1 }, { month: '2026-09', checked: 10, proposed: 4 }],
  pairs: [
    { original: 'nakita ni guard', suggested: 'seen by guard' },
    { original: 'nakita ni supervisor', suggested: 'seen by supervisor' },
    { original: 'only once here', suggested: 'only twice here' },
  ],
}

afterEach(() => { vi.restoreAllMocks() })

describe('GuardCoachingCard', () => {
  it('renders nothing for an empty result (denied and "no data" look the same)', () => {
    const { container } = render(<GuardCoachingCard data={{ categories: {}, monthlyTrend: [], pairs: [] }} />)
    expect(container.firstChild).toBeNull()
  })
  it('shows human category labels with counts, biggest first', () => {
    render(<GuardCoachingCard data={full} />)
    const items = screen.getAllByTestId('coaching-category').map((e) => e.textContent)
    expect(items[0]).toMatch(/Taglish → English.*6/)
    expect(items[1]).toMatch(/Grammar.*3/)
  })
  it('lists a word swap only when it was seen at least twice', () => {
    render(<GuardCoachingCard data={full} />)
    expect(screen.getByTestId('coaching-swaps')).toHaveTextContent(/nakita.*seen.*2/)
    expect(screen.getByTestId('coaching-swaps').textContent).not.toMatch(/once.*twice/)
  })
  it('monthly trend: PHT month labels, counts under 5 checked, a percentage from 5', () => {
    render(<GuardCoachingCard data={full} />)
    const rows = screen.getAllByTestId('coaching-trend-row').map((e) => e.textContent)
    expect(rows[0]).toMatch(/Aug 2026.*3.*1 of 3/)
    expect(rows[1]).toMatch(/Sep 2026.*10.*40\.0 %/)
  })
  it('has the anchor the statistics page links to, and a staff-only note', () => {
    const { container } = render(<GuardCoachingCard data={full} />)
    expect(container.querySelector('#ai-coaching')).not.toBeNull()
    expect(container.textContent).toMatch(/staff only/i)
  })
  it('renders with no swaps (all pairs unique) without an empty swaps heading', () => {
    render(<GuardCoachingCard data={{ ...full, pairs: [{ original: 'a b', suggested: 'a c' }] }} />)
    expect(screen.queryByTestId('coaching-swaps')).toBeNull()
  })
  // The categories object is keyed by the raw category, but the ROW label can repeat: a known key shows its human label,
  // an unknown one shows itself, so `grammar` and a stray `Grammar` both read "Grammar".
  // MUTATION: key={c.label} (label only) -> React logs a duplicate-key error -> red
  it('two categories that render the SAME label both show, with no duplicate-key warning', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<GuardCoachingCard data={{ ...full, categories: { grammar: 3, Grammar: 2 } }} />)
    const items = screen.getAllByTestId('coaching-category').map((e) => e.textContent)
    expect(items).toEqual(['Grammar3', 'Grammar2'])
    const keyWarnings = err.mock.calls.filter((c) => /same key|unique "key"/i.test(String(c[0]) + String(c[1] ?? '')))
    expect(keyWarnings).toEqual([])
  })
})

// MUTATION: ignore `subject` (always the guard wording) -> the SA case red; change the default wording -> the guard case red.
describe('GuardCoachingCard subject', () => {
  it('default (guard) keeps the guard / UIR wording', () => {
    const { container } = render(<GuardCoachingCard data={full} />)
    expect(container.textContent).toContain("Last 12 months of this guard's UIRs, by incident date.")
    expect(container.textContent).toContain('Under 5 checked UIRs shows counts')
    expect(container.textContent).not.toMatch(/Critical Incident|this SA/)
  })
  it('subject="sa" says SA / Critical Incidents and no guard / UIR words', () => {
    const { container } = render(<GuardCoachingCard data={full} subject="sa" />)
    expect(container.textContent).toContain("Last 12 months of this SA's Critical Incidents, by incident date.")
    expect(container.textContent).toContain('Under 5 checked Critical Incidents shows counts')
    expect(container.textContent).not.toMatch(/this guard|UIR/)
  })
})

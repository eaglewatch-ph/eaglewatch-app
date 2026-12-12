import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import DqIssueRow from '../DqIssueRow'

const base = {
  store: 'PS Glorietta',
  storeHref: '/d/1',
  region: 'NCR',
  detail: 'IDOF 10h ≠ window 12h',
  sa: <span>Ana</span>,
  fix: <button>Fix</button>,
}

const dots = (container: HTMLElement) => [...container.querySelectorAll('span')].filter((s) => s.textContent === '·')

describe('DqIssueRow', () => {
  it('separates every segment with the same dot, incl. the Manhour Deviation link', () => {
    const { container } = render(<ul><DqIssueRow {...base} manhourHref="/mhd" /></ul>)
    const found = dots(container)
    expect(found).toHaveLength(4) // store·region·detail·link · (md-only) SA
    expect(found.every((d) => d.getAttribute('aria-hidden') === 'true')).toBe(true) // decorative: not read out
    // only the last dot (before the SA/Fix block) is hidden on a phone, where that block sits on its own line
    expect(found.filter((d) => d.classList.contains('hidden') && d.classList.contains('md:inline'))).toEqual([found[3]])
    expect(screen.getByRole('link', { name: 'Manhour Deviation' })).toHaveAttribute('href', '/mhd')
  })

  it('omits the link and its dot when there is no drift link', () => {
    const { container } = render(<ul><DqIssueRow {...base} manhourHref={null} /></ul>)
    expect(dots(container)).toHaveLength(3)
    expect(screen.queryByRole('link', { name: 'Manhour Deviation' })).toBeNull()
  })
})

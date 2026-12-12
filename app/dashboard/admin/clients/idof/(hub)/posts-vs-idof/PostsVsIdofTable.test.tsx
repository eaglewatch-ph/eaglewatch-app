import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PostsVsIdofTable } from './PostsVsIdofTable'
import type { SiteRow } from '@/lib/post-proposals/posts-vs-idof'

let url = ''
const navigations: string[] = []

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(url),
  usePathname: () => '/dashboard/admin/clients/idof/posts-vs-idof',
  useRouter: () => ({
    replace: (href: string) => { navigations.push(href) },
    push: (href: string) => { navigations.push(href) },
  }),
}))

afterEach(cleanup)
beforeEach(() => {
  url = ''
  navigations.length = 0
})

const emptyCmp: SiteRow['cmp'] = {
  cells: [
    { shift: 'DS', dow: 'monday', sampleDate: '2026-09-28', posts: 1, authorized: 3 },
    { shift: 'NS', dow: 'monday', sampleDate: '2026-09-28', posts: 2, authorized: 2 },
  ],
  mismatch: true,
  summary: { DS: 'Mon +2', NS: '✓' },
}
const matchCmp: SiteRow['cmp'] = { cells: [], mismatch: false, summary: { DS: '✓', NS: '✓' } }

function row(o: Partial<SiteRow> & { id: string }): SiteRow {
  return {
    id: o.id, name: o.name ?? o.id, client: o.client ?? null, darEnabled: o.darEnabled ?? false,
    bucket: o.bucket ?? 'mismatch', cmp: o.cmp ?? emptyCmp, openProposal: o.openProposal ?? null,
    temporaryPosts: o.temporaryPosts ?? 0,
    idofInForce: o.idofInForce ?? false, hasInactivePostsOnly: o.hasInactivePostsOnly ?? false,
  }
}

function baseProps(rows: SiteRow[]) {
  return {
    rows,
    counts: { mismatch: 1, matches: 1, not_set_up: 1, no_idof: 1 },
    clients: ['Acme'],
    filters: { bucket: 'mismatch' as const, client: null, dar: 'all' as const, q: '' },
    page: 1,
    totalPages: 1,
    total: rows.length,
    emptyState: 'Nothing here.',
  }
}

describe('PostsVsIdofTable — rows and actions', () => {
  it('renders a site row with its name link, client, and DS/NS delta', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', name: 'Alpha', client: 'Acme', cmp: emptyCmp })])} />)
    const links = screen.getAllByRole('link', { name: 'Alpha' })
    expect(links[0]).toHaveAttribute('href', '/dashboard/admin/clients/detachments/a')
    expect(screen.getAllByText('Acme').length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Mon \+2/).length).toBeGreaterThan(0)
  })

  it('open proposal takes precedence: shows "Open proposal →" to the posts page', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', bucket: 'mismatch', openProposal: 'draft' })])} />)
    const link = screen.getAllByRole('link', { name: 'Open proposal →' })[0]
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/a/posts')
    expect(screen.getAllByText('Draft').length).toBeGreaterThan(0)
  })

  it('mismatch with no open proposal offers "Draft a proposal to match →" with ?match=idof', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', bucket: 'mismatch', openProposal: null })])} />)
    const link = screen.getAllByRole('link', { name: 'Draft a proposal to match →' })[0]
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/a/posts?match=idof')
  })

  it('not_set_up offers "Set up posts →" to the plain posts page', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', bucket: 'not_set_up' })])} />)
    const link = screen.getAllByRole('link', { name: 'Set up posts →' })[0]
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/a/posts')
  })

  it('not_set_up with inactive-only posts and an IDOF in force offers "Draft a proposal to match →" instead, with grey "all posts inactive" context', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', bucket: 'not_set_up', hasInactivePostsOnly: true, idofInForce: true })])} />)
    const link = screen.getAllByRole('link', { name: 'Draft a proposal to match →' })[0]
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/a/posts?match=idof')
    expect(screen.getAllByText('all posts inactive').length).toBeGreaterThan(0)
    expect(screen.queryByRole('link', { name: 'Set up posts →' })).not.toBeInTheDocument()
  })

  it('not_set_up with inactive-only posts but NO IDOF in force still offers "Set up posts →"', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', bucket: 'not_set_up', hasInactivePostsOnly: true, idofInForce: false })])} />)
    const link = screen.getAllByRole('link', { name: 'Set up posts →' })[0]
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/a/posts')
    expect(screen.queryByText('all posts inactive')).not.toBeInTheDocument()
  })

  // Same precedence rule as IdofMismatchWidget / IdofSavedNotice: open
  // proposal > IDOF in force > plain text. ActionCell already checks
  // `row.openProposal` before any bucket-specific branch, so inactive-only +
  // no IDOF in force + an open proposal must still win with "Open proposal
  // →", not fall through to "Set up posts →".
  it('not_set_up, inactive-only, NO IDOF in force, but an open proposal still wins with "Open proposal →"', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', bucket: 'not_set_up', hasInactivePostsOnly: true, idofInForce: false, openProposal: 'submitted' })])} />)
    const link = screen.getAllByRole('link', { name: 'Open proposal →' })[0]
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/a/posts')
    expect(screen.queryByRole('link', { name: /Set up posts|Draft a proposal to match/ })).not.toBeInTheDocument()
  })

  it('no_idof shows explanatory text, not a link', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', bucket: 'no_idof' })])} />)
    expect(screen.getAllByText('No permanent IDOF in force over the next 7 days.').length).toBeGreaterThan(0)
    expect(screen.queryByRole('link', { name: /Draft a proposal|Open proposal|Set up posts/ })).not.toBeInTheDocument()
  })

  it('matches bucket with no proposal shows a neutral placeholder', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', bucket: 'matches', cmp: matchCmp })])} />)
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
  })

  it('shows the temporary post count as context text when present', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', temporaryPosts: 3 })])} />)
    expect(screen.getAllByText('+3 temporary').length).toBeGreaterThan(0)
  })

  it('renders the empty-state text when there are no rows', () => {
    render(<PostsVsIdofTable {...baseProps([])} />)
    expect(screen.getByText('Nothing here.')).toBeInTheDocument()
  })
})

describe('PostsVsIdofTable — expand grid', () => {
  it('toggles aria-expanded and reveals the per-cell grid', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', cmp: emptyCmp })])} />)
    const toggles = screen.getAllByRole('button', { name: /Show detail|Hide detail/ }).filter((b) => b.hasAttribute('aria-expanded'))
    const toggle = toggles[0]
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('1/3')).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getAllByText('1/3').length).toBeGreaterThan(0)
    const controlsId = toggle.getAttribute('aria-controls')
    expect(controlsId).toBeTruthy()
    expect(document.getElementById(controlsId!)).not.toBeNull()
  })
})

describe('PostsVsIdofTable — a11y', () => {
  it('marks the active bucket chip aria-pressed and the others not', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a' })])} filters={{ bucket: 'matches', client: null, dar: 'all', q: '' }} />)
    expect(screen.getByRole('button', { name: /Mismatch/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: /Matches/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Not set up/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: /No IDOF/ })).toHaveAttribute('aria-pressed', 'false')
  })

  it('gives every desktop <th> a scope="col"', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a' })])} />)
    const headers = screen.getAllByRole('columnheader')
    expect(headers.length).toBeGreaterThan(0)
    for (const th of headers) expect(th).toHaveAttribute('scope', 'col')
  })

  it('gives each row\'s mobile-card expand button a distinct, per-row accessible name', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a', name: 'Alpha' }), row({ id: 'b', name: 'Bravo' })])} />)
    const alphaToggle = screen.getByRole('button', { name: 'Show detail for Alpha' })
    const bravoToggle = screen.getByRole('button', { name: 'Show detail for Bravo' })
    expect(alphaToggle).not.toBe(bravoToggle)
    fireEvent.click(alphaToggle)
    expect(screen.getByRole('button', { name: 'Hide detail for Alpha' })).toBe(alphaToggle)
    expect(screen.getByRole('button', { name: 'Show detail for Bravo' })).toBe(bravoToggle)
  })
})

describe('PostsVsIdofTable — filters write the URL, navigating, and reset page', () => {
  it('changing the client select calls router (navigating, not shallow) and drops any existing page param', () => {
    url = 'bucket=mismatch&page=2'
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a' })])} filters={{ bucket: 'mismatch', client: null, dar: 'all', q: '' }} page={2} totalPages={3} total={50} />)
    fireEvent.change(screen.getByLabelText('Filter by client'), { target: { value: 'Acme' } })
    expect(navigations).toHaveLength(1)
    expect(navigations[0]).toContain('client=Acme')
    expect(navigations[0]).not.toContain('page=')
  })

  it('changing the DAR select navigates and resets page', () => {
    url = 'page=3'
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a' })])} page={3} totalPages={5} total={100} />)
    fireEvent.change(screen.getByLabelText('Filter by DAR enabled'), { target: { value: 'yes' } })
    expect(navigations[0]).toContain('dar=yes')
    expect(navigations[0]).not.toContain('page=')
  })

  it('clicking a bucket chip navigates with the new bucket and resets page', () => {
    url = 'page=2'
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a' })])} page={2} totalPages={4} total={90} />)
    fireEvent.click(screen.getByRole('button', { name: /Matches/ }))
    expect(navigations[0]).toContain('bucket=matches')
    expect(navigations[0]).not.toContain('page=')
  })

  it('pagination Next writes a navigating page param', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a' })])} page={1} totalPages={3} total={60} />)
    fireEvent.click(screen.getByRole('button', { name: 'Next ›' }))
    expect(navigations[0]).toContain('page=2')
  })
})

describe('PostsVsIdofTable — filter bar fits a 390px screen', () => {
  // jsdom does no real layout, so these assert the Tailwind width-capping
  // utilities are present (the same `max-w-[12rem]` HistoryFilters.tsx
  // already uses on its own "Filter by client" / "Filter by detachment"
  // selects, in the same clients/idof/ family of pages) rather than a
  // measured pixel width. A client's real name (e.g. a long corporate name)
  // has no length limit, and a `<select>` with no width cap renders as wide
  // as its longest `<option>` text — 422px measured in a real browser at
  // 390px viewport, before this fix.
  it('caps the client select so it cannot render wider than the filter bar', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a' })])} clients={['A Very Long Corporate Client Name That Would Overflow A Phone Screen Inc.']} />)
    const select = screen.getByLabelText('Filter by client')
    expect(select.className).toMatch(/max-w-\[12rem\]/)
  })

  it('caps the DAR select the same way, for consistency with the client select', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a' })])} />)
    const select = screen.getByLabelText('Filter by DAR enabled')
    expect(select.className).toMatch(/max-w-\[12rem\]/)
  })

  it('keeps the search input shrinkable (min-w-0 on a flex child, so it never forces the row to overflow)', () => {
    render(<PostsVsIdofTable {...baseProps([row({ id: 'a' })])} />)
    const input = screen.getByLabelText('Search sites')
    expect(input.className).toMatch(/min-w-0/)
  })
})

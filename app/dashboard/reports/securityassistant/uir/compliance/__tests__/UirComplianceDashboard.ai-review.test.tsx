// "Needs AI review" on the UIR Compliance board (plan Task 13): per-row marker, "AI review first" sort, page-top shortcut
// to the section's own queue, and the muted unavailable line. The server decides who sees any of it (aiReview prop).
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, within, fireEvent } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir/compliance',
  useSearchParams: () => new URLSearchParams(),
}))

import UirComplianceDashboard from '../UirComplianceDashboard'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { TAP_MD } from '@/lib/ui/tap-target'

afterEach(cleanup)

const DAY = '2026-11-03'
const row = (id: string, name: string | null, over: Record<string, unknown> = {}) => ({
  guard_id: id, full_name: name, guard_code: `C-${id}`, store_id: 's1', store_name: 'Store 1',
  detachment_id: null, detachment_name: null, report_date: DAY, uir_count: 1, ...over,
})
const ROWS = [row('g1', 'Ana Reyes'), row('g2', 'Ben Cruz'), row('g3', 'Cara Diaz'), row('g2', 'Ben Cruz', { store_id: 's2' })]
type AiReview = React.ComponentProps<typeof UirComplianceDashboard>['aiReview']
const BASE = UIR_SECTIONS.mcdonalds.basePath

const renderIt = (aiReview?: AiReview, over: { basePath?: string; rows?: ReturnType<typeof row>[] } = {}) => render(
  <UirComplianceDashboard rows={over.rows ?? ROWS} stores={[]} isAdmin defaultDate={DAY} sas={[]} storeToSaName={{}}
    detachmentToSaName={{}} basePath={over.basePath ?? BASE} {...(aiReview === undefined ? {} : { aiReview })} />,
)
const aiLinks = () => screen.queryAllByRole('link', { name: /^AI review →/ })
/** Guard names in table order, one per body row. */
const order = () => screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[1].textContent)

describe('UirComplianceDashboard AI review marker', () => {
  // MUTATION: show the marker when aiReview is unavailable (or on every row) -> red.
  it('marks EVERY row of a marked guard and no other row, linking to the guard-day editor', () => {
    renderIt({ guardIds: ['g2'], uirCount: 2 })
    const links = aiLinks()
    expect(links).toHaveLength(2)
    for (const l of links) {
      expect(l).toHaveAttribute('href', '/dashboard/reports/securityassistant/uir/guards/g2/day/2026-11-03')
      expect(l.className).toContain(TAP_MD)
    }
    expect(links[0]).toHaveAccessibleName(/^AI review → for Ben Cruz on /)
    expect(within(links[0]).getByText(/for Ben Cruz on/)).toHaveClass('sr-only')
  })

  it('names the guard by code, then a neutral word, when there is no name', () => {
    renderIt({ guardIds: ['g1', 'g4'], uirCount: 2 }, { rows: [row('g1', null), row('g4', null, { guard_code: null })] })
    expect(screen.getByRole('link', { name: /^AI review → for C-g1 on / })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /^AI review → for Guard on / })).toBeInTheDocument()
  })

  it('unavailable ⇒ one muted line and no marker, no sort, no shortcut', () => {
    renderIt({ unavailable: true })
    expect(screen.getByText("AI review markers couldn't be loaded.")).toBeInTheDocument()
    expect(aiLinks()).toHaveLength(0)
    expect(screen.queryByRole('button', { name: 'AI review first' })).toBeNull()
    expect(screen.queryByRole('link', { name: /Review all AI suggestions/ })).toBeNull()
  })

  it('null, absent and nothing waiting render identically to today (no marker, sort, shortcut or line)', () => {
    // radix ids are per-mount counters; strip them so two mounts compare equal
    const html = (r: { container: HTMLElement }) => r.container.innerHTML.replace(/radix-[^"]*/g, 'radix')
    const absent = html(renderIt())
    cleanup()
    expect(html(renderIt(null))).toBe(absent)
    cleanup()
    expect(html(renderIt({ guardIds: [], uirCount: 0 }))).toBe(absent)
  })
})

describe('UirComplianceDashboard AI review first sort', () => {
  // MUTATION: an unstable sort (e.g. sort by marked only with a reversing comparator) -> the order assertions go red.
  it('toggle (aria-pressed) puts marked rows first, otherwise today\'s order, and back', () => {
    renderIt({ guardIds: ['g3', 'g2'], uirCount: 2 })
    expect(order()).toEqual(['Ana Reyes', 'Ben Cruz', 'Cara Diaz', 'Ben Cruz'])
    const btn = screen.getByRole('button', { name: 'AI review first' })
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    // stable: Ben (first), Cara, Ben (second) keep their relative order; Ana moves last
    expect(order()).toEqual(['Ben Cruz', 'Cara Diaz', 'Ben Cruz', 'Ana Reyes'])
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    expect(order()).toEqual(['Ana Reyes', 'Ben Cruz', 'Cara Diaz', 'Ben Cruz'])
  })

  it('is hidden when nothing is marked', () => {
    renderIt({ guardIds: [], uirCount: 0 })
    expect(screen.queryByRole('button', { name: 'AI review first' })).toBeNull()
  })
})

describe('UirComplianceDashboard AI review shortcut', () => {
  // MUTATION: hard-code the McDonald's queue route -> the other-clients / planet-sports cases go red.
  it.each(Object.values(UIR_SECTIONS))('links to $key\'s own queue with ?ai=1 only', (section) => {
    renderIt({ guardIds: ['g1'], uirCount: 3 }, { basePath: section.basePath })
    const link = screen.getByRole('link', { name: /Review all AI suggestions/ })
    expect(link).toHaveAttribute('href', `${section.basePath}?ai=1`)
    expect(link.textContent).toBe('→ Review all AI suggestions')
  })

  it('reads in the singular and the plural, with the PHT day', () => {
    renderIt({ guardIds: ['g1'], uirCount: 1 })
    const one = screen.getByText(/has AI suggestions waiting/).textContent ?? ''
    expect(one).toMatch(/^1 UIR from .*2026.* has AI suggestions waiting/)
    cleanup()
    renderIt({ guardIds: ['g1'], uirCount: 4 })
    expect(screen.getByText(/have AI suggestions waiting/).textContent).toMatch(/^4 UIRs from .* have AI suggestions waiting/)
  })

  it('is hidden when uirCount is 0', () => {
    renderIt({ guardIds: ['g1'], uirCount: 0 })
    expect(screen.queryByRole('link', { name: /Review all AI suggestions/ })).toBeNull()
  })
})

describe('UirComplianceDashboard AI review notices when UIRs are optional (R1-B6)', () => {
  // A client with the switch OFF can still have voluntarily filed UIRs with pending suggestions; the early not-required return dropped the notice.
  it('keeps the waiting count, the review link and the unavailable line beside the not-required note', () => {
    const base = { rows: [], stores: [], isAdmin: true, defaultDate: DAY, sas: [], storeToSaName: {}, detachmentToSaName: {}, basePath: BASE, notRequiredNote: "UIRs aren't required for Planet Sports." }
    render(<UirComplianceDashboard {...base} aiReview={{ guardIds: ['g1'], uirCount: 2 }} />)
    expect(screen.getByText("UIRs aren't required for Planet Sports.")).toBeInTheDocument()
    expect(screen.getByText(/have AI suggestions waiting/).textContent).toMatch(/^2 UIRs from /)
    expect(screen.getByRole('link', { name: /Review all AI suggestions/ })).toHaveAttribute('href', `${BASE}?ai=1`)
    cleanup()
    render(<UirComplianceDashboard {...base} aiReview={{ unavailable: true }} />)
    expect(screen.getByText("AI review markers couldn't be loaded.")).toBeInTheDocument()
  })
})

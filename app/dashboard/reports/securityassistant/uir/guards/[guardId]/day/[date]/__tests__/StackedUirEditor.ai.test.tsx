import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { StrictMode } from 'react'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'

const updateUir = vi.hoisted(() => vi.fn())
const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/uir/actions', () => ({ updateUir }))
vi.mock('@/components/reports/RiskCategorySelect', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({
  applyGrammar: vi.fn(), rejectGrammar: vi.fn(), getGrammarHistory: vi.fn(async () => ({ ok: true, data: [] })),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import StackedUirEditor from '../StackedUirEditor'

// Task 10b: the AI panel on the guard-day editor. The REAL panel runs here; only the network is stubbed, so the assertions
// count the paid-path requests (POST /api/ai-grammar/review) exactly as the browser would make them.
const mk = (id: string, status = 'pending') => ({
  id, uir_ref: `UIR-${id}`, incident_date: '2026-01-15T02:00:00Z', review_status: status, risk_category: null,
  who_text: 'A who', what_text: 'A what', when_text: null, where_text: null, why_text: 'B why', how_text: 'A how',
  actions_taken: null, agency_notified: false, guard_controllable: null, reviewer_notes: null, narrative_rev: 3,
})
const READY = { status: 'ready', rev: 3, current: { what_text: 'A what' }, checkedFields: 1, uncheckedFields: 0, paused: false, items: [] }
const reviewCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/api/ai-grammar/review')
const callsFor = (id: string) => reviewCalls().filter(([, init]) => JSON.parse(init.body).id === id).length
const cardOf = (ref: string) => screen.getByText(new RegExp(ref)).closest('[class*="rounded"]') as HTMLElement
const toggle = (ref: string) => {
  const card = cardOf(ref)
  fireEvent.click(within(card).getByRole('button', { name: /^(Edit|Collapse)$/ }))
}
const panels = () => document.querySelectorAll('[data-ai-grammar-panel]')

beforeEach(() => {
  updateUir.mockReset(); fetchMock.mockReset(); localStorage.clear()
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(READY), { status: 200, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.unstubAllGlobals() })

describe('StackedUirEditor without the AI hint (1)', () => {
  // MUTATION: render the panel / provider regardless of aiReviewHint (drop the `aiReviewHint &&` guard) -> red
  it.each([
    ['explicit false', false],
    ['omitted', undefined],
  ])('(1) %s: no panel, no request, and the markup is exactly today\'s (collapsed + expanded snapshot)', async (_n, hint) => {
    const { container } = render(<StackedUirEditor uirs={[mk('u1')]} canEdit {...(hint === undefined ? {} : { aiReviewHint: hint })} />)
    expect(container.innerHTML).toMatchSnapshot('collapsed')
    toggle('UIR-u1')
    expect(container.innerHTML).toMatchSnapshot('expanded')
    await new Promise((r) => setTimeout(r, 20))
    expect(panels().length).toBe(0)
    expect(reviewCalls().length).toBe(0)
  })
})

describe('StackedUirEditor with the AI hint: requests (2)', () => {
  // MUTATION: mount the panel outside the card's provider (render it in the collapsed header, or above the provider) -> red
  it('(2a) collapsed cards make NO request', async () => {
    render(<StackedUirEditor uirs={[mk('u1'), mk('u2')]} canEdit aiReviewHint />)
    await new Promise((r) => setTimeout(r, 20))
    expect(reviewCalls().length).toBe(0)
    expect(panels().length).toBe(0)
  })
  it('(2b) expanding asks exactly once per UIR; collapse + expand does not ask again', async () => {
    render(<StackedUirEditor uirs={[mk('u1')]} canEdit aiReviewHint />)
    toggle('UIR-u1')
    await waitFor(() => expect(callsFor('u1')).toBe(1))
    toggle('UIR-u1')
    toggle('UIR-u1')
    await new Promise((r) => setTimeout(r, 30))
    expect(panels().length).toBe(1)
    expect(callsFor('u1')).toBe(1)
  })
  it('(2c) StrictMode: still one request', async () => {
    render(<StrictMode><StackedUirEditor uirs={[mk('u1')]} canEdit aiReviewHint /></StrictMode>)
    toggle('UIR-u1')
    await waitFor(() => expect(callsFor('u1')).toBe(1))
    await new Promise((r) => setTimeout(r, 30))
    expect(callsFor('u1')).toBe(1)
  })
  it('(2d) two expanded cards ask once each; a non-pending UIR gets no panel and no request', async () => {
    render(<StackedUirEditor uirs={[mk('u1'), mk('u2'), mk('u3', 'approved')]} canEdit aiReviewHint />)
    toggle('UIR-u1'); toggle('UIR-u2'); toggle('UIR-u3')
    await waitFor(() => expect(callsFor('u1')).toBe(1))
    await waitFor(() => expect(callsFor('u2')).toBe(1))
    await new Promise((r) => setTimeout(r, 30))
    expect(callsFor('u3')).toBe(0)
    expect(reviewCalls().length).toBe(2)
    expect(panels().length).toBe(2)
  })
  it('a read-only viewer (canEdit false) never gets a panel even with the hint', async () => {
    render(<StackedUirEditor uirs={[mk('u1')]} canEdit={false} aiReviewHint />)
    toggle('UIR-u1')
    await new Promise((r) => setTimeout(r, 20))
    expect(panels().length).toBe(0)
    expect(reviewCalls().length).toBe(0)
  })
})

// Final-wave M6: the REAL panel returns a ready view NEWER than the props (rev 4 vs props rev 3). The panel pushes that text into
// the card's provider, and the card's form must follow it (the same all-or-nothing adopt as an AI apply).
describe('StackedUirEditor: a ready view newer than the props (M6)', () => {
  const READY4 = {
    status: 'ready', rev: 4, current: { who_text: 'A who', what_text: 'Server what 4', where_text: null, why_text: 'B why', actions_taken: null, how_text: 'A how' },
    checkedFields: 1, uncheckedFields: 0, paused: false, items: [],
  }
  const el = (n: string) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${n}"]`)!
  const rev = () => document.querySelector<HTMLInputElement>('input[name="__narrative_rev"]')!.value
  beforeEach(() => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(READY4), { status: 200, headers: { 'content-type': 'application/json' } }))
  })
  // MUTATION: stop pushing the ready view into the provider (drop the applyServerUpdate(view.current, view.rev) effect in AiGrammarPanel) -> red
  it('WHAT untouched: the textarea and the base rev follow the rev-4 view', async () => {
    render(<StackedUirEditor uirs={[mk('u1')]} canEdit aiReviewHint />)
    toggle('UIR-u1')
    await waitFor(() => expect(el('what_text').value).toBe('Server what 4'))
    expect(rev()).toBe('4')
    expect(screen.queryByText(/was updated while you were editing/)).toBeNull()
  })
  // MUTATION: as above, or let adopt() take the clean fields while WHAT is held -> red
  it('WHAT typed: the typed text stays, the notice is shown and the base rev stays 3', async () => {
    render(<StackedUirEditor uirs={[mk('u1')]} canEdit aiReviewHint />)
    toggle('UIR-u1')
    fireEvent.input(el('what_text'), { target: { value: 'my typed what' } })
    await waitFor(() => expect(screen.getByText(/was updated while you were editing/)).toBeTruthy())
    expect(el('what_text').value).toBe('my typed what')
    expect(rev()).toBe('3')
  })
})

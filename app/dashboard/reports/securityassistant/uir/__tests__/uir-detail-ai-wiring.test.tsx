import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), 'utf8')
const D = 'app/dashboard/reports/securityassistant/uir'

// ---- the page's data layer: a chainable stub (every query method returns the builder, awaiting it gives []) ----
const state = vi.hoisted(() => ({ hint: true, status: 'pending', row: null as Record<string, unknown> | null }))
const seen = vi.hoisted(() => ({} as Record<string, { text: boolean; history: boolean; props: Record<string, unknown> }>))

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
  redirect: () => { throw new Error('NEXT_REDIRECT') },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient() }))
function makeClient() {
  return {
    storage: { from: () => ({ getPublicUrl: () => ({ data: { publicUrl: 'x' } }) }) },
    from(table: string) {
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq', 'is', 'gte', 'lt', 'gt', 'order', 'limit']) b[m] = () => b
      b.maybeSingle = () => Promise.resolve({ data: table === 'guard_uirs' ? state.row : null })
      b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [] }).then(res)
      return b
    },
  }
}
vi.mock('@/lib/auth', () => ({
  requireSaOrAdminPage: async () => ({ isAdmin: true, roles: [] }),
  assertSaUirAccess: () => true,
}))
vi.mock('@/lib/roles', () => ({ hasSuperAdminRole: () => false }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null, canEditSection: () => true }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: async () => undefined }))
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: async () => state.hint }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => 0 }))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({
  getGrammarHistory: async () => ({ ok: true, data: [] }),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/components/datetime/PhtDateTime', () => ({ PhtDateTime: () => null }))
vi.mock('@/components/reports/ReportStatusBadge', () => ({ default: () => null }))
vi.mock('@/components/reports/UirSiblingsPanel', () => ({ default: () => null }))
vi.mock('../UirDetailCopyButtons', () => ({ default: () => null }))
vi.mock('../UirLiveLinkChip', () => ({ UirLiveLinkChip: () => null }))
vi.mock('../[id]/UirDeleteButton', () => ({ default: () => null }))
vi.mock('../[id]/UirReassignButton', () => ({ default: () => null }))

// Probes: each records whether it can read the page's two providers (that is what NESTING means), and its props.
async function makeProbe(name: string) {
  const { useReportText } = await import('@/components/reports/ai-grammar/ReportTextProvider')
  const { useNarrativeHistory } = await import('@/components/reports/ai-grammar/NarrativeHistory')
  return function Probe(props: Record<string, unknown>) {
    seen[name] = { text: useReportText() !== null, history: useNarrativeHistory() !== null, props }
    return <span data-probe={name} />
  }
}
vi.mock('../UirDecisionBar', async () => ({ default: await makeProbe('bar') }))
vi.mock('@/components/reports/ai-grammar/AiGrammarPanel', async () => ({ default: await makeProbe('panel') }))
vi.mock('../UirReviewForm', async () => ({ default: await makeProbe('form') }))

import UirDetailPage from '../[id]/page'

const UIR_ID = '11111111-1111-4111-8111-111111111111'
async function renderPage() {
  const ui = await UirDetailPage({ params: Promise.resolve({ id: UIR_ID }) })
  return render(ui)
}

beforeEach(() => {
  for (const k of Object.keys(seen)) delete seen[k]
  state.hint = true
  state.status = 'pending'
  state.row = {
    id: UIR_ID, uir_ref: 'U-1', guard_id: 'g1', incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
    review_status: 'pending', incident_type: null, risk_category: 'blue', narrative_rev: 3,
    who_text: 'who', what_text: 'what', when_text: 'when', where_text: 'where', why_text: 'why', how_text: null,
    actions_taken: 'acts', agency_notified: false, guard_controllable: null, photo_urls: [], email_recipients: null,
    reviewer_notes: null, reviewed_at: null, approved_at: null, latitude: null, longitude: null,
    store_id: 's1', detachment_id: 'd1', stores: { name: 'Store' }, detachments: { name: 'Det' }, guards: { full_name: 'G', guard_code: 'G1' },
  }
})
afterEach(cleanup)

describe('UIR detail AI wiring', () => {
  it('the page computes the hint (edit axis via the helper) and feeds the history provider and the decision bar', () => {
    const src = read(`${D}/[id]/page.tsx`)
    expect(src).toMatch(/import \{ reviewHint \} from '@\/lib\/ai-grammar\/review-hint'/)
    expect(src).toMatch(/const \[adminAccess, hint\] = await Promise\.all\(\[getAdminAccess\(\), reviewHint\('uir_review'\)\]\)/)
    expect(src).toMatch(/const aiReviewHint = canEdit && hint/)
    expect(src).toMatch(/<NarrativeHistoryProvider kind="uir" reportId=\{uir\.id\} enabled=\{aiReviewHint\}>/)
    expect(src).toMatch(/<ReportTextProvider initialRev=\{uir\.narrative_rev\} initialValues=\{pickNarrativeValues\(row, UIR_NARRATIVE_FIELDS\)\}>/)
  })

  // MUTATION: render the history provider as a bare fragment (panel/form/bar outside it) -> red
  // MUTATION: render the report-text provider as a bare fragment -> red
  it('NESTING: the decision bar, the panel and the form each sit inside BOTH providers, and the bar gets the hint', async () => {
    await renderPage()
    for (const name of ['bar', 'panel', 'form']) {
      expect(seen[name], `${name} rendered`).toBeDefined()
      expect(seen[name].text, `${name} reads useReportText()`).toBe(true)
      expect(seen[name].history, `${name} sits under NarrativeHistoryProvider`).toBe(true)
    }
    expect(seen.bar.props.aiReviewHint).toBe(true)
    expect(seen.panel.props).toMatchObject({ kind: 'uir', reportId: UIR_ID, eligibilityKey: 'pending' })
  })

  // MUTATION: drop tabIndex={-1} from the #ai-grammar-panel wrapper in page.tsx -> red (X1)
  it('the panel mounts only when hinted AND pending, inside a focusable (tabIndex -1) #ai-grammar-panel wrapper, after the bar and before the form', async () => {
    const { container } = await renderPage()
    const wrap = container.querySelector('#ai-grammar-panel') as HTMLElement
    expect(wrap).not.toBeNull()
    expect(wrap.getAttribute('tabindex')).toBe('-1')
    expect(wrap.className).toContain('focus:outline-none')
    const bar = container.querySelector('[data-probe="bar"]') as Node
    const panel = container.querySelector('[data-probe="panel"]') as Node
    const form = container.querySelector('[data-probe="form"]') as Node
    expect(wrap.contains(panel)).toBe(true)
    expect(bar.compareDocumentPosition(wrap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(wrap.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  // MUTATION: drop role="region" / aria-label from the #ai-grammar-panel wrapper in page.tsx -> red (the focused wrapper has no accessible name)
  it('the focused wrapper has an accessible name (a labelled region), so "Review suggestions" lands somewhere announced', async () => {
    const { container } = await renderPage()
    const region = within(container).getByRole('region', { name: 'AI grammar review' })
    expect(region.id).toBe('ai-grammar-panel')
    expect(within(container).getByLabelText('AI grammar review')).toBe(region)
  })
  // MUTATION: drop `aiReviewHint &&` from the panel gate in page.tsx -> red (hint off); drop the status check -> red (approved)
  it('hint off, or a UIR that is not pending, renders no panel wrapper at all (the bar and form still render)', async () => {
    state.hint = false
    const off = await renderPage()
    expect(off.container.querySelector('#ai-grammar-panel')).toBeNull()
    expect(seen.panel).toBeUndefined()
    expect(seen.bar.props.aiReviewHint).toBe(false)
    expect(seen.form).toBeDefined()
    cleanup()
    for (const k of Object.keys(seen)) delete seen[k]
    state.hint = true
    state.row = { ...state.row!, review_status: 'approved' }
    const approved = await renderPage()
    expect(approved.container.querySelector('#ai-grammar-panel')).toBeNull()
    expect(seen.panel).toBeUndefined()
    expect(seen.bar.props.reviewStatus).toBe('approved')
  })

  it('the form shows a history link under each of the six narrative fields', () => {
    const src = read(`${D}/UirReviewForm.tsx`)
    expect(src).toMatch(/<NarrativeHistoryLink field=\{`\$\{w\}_text` as const\} \/>/)
    expect(src).toMatch(/<NarrativeHistoryLink field="actions_taken" \/>/)
  })

  // The nudge-count gate (audience AND pending) is a BEHAVIOUR now: UirDecisionBar.nudge.test.tsx
  // "pending → for_revision → pending …" and "hint off ⇒ never nudges" hold it (MUTATION: gate on the hint only -> red).
  it('the decision bar never reads the provider count raw (it goes through the shared hook)', () => {
    const src = read(`${D}/UirDecisionBar.tsx`)
    expect(src).not.toMatch(/\.pendingCount/)
    expect(src).not.toMatch(/aiAck/)
  })
})

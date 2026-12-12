// new/page.tsx with ?fromIdof= ("Save and add another"): the form starts from the last entry's paperwork only,
// the id is scoped to THIS detachment, and the form is keyed on it so each add-another remounts the subtree.
import { renderToStaticMarkup } from 'react-dom/server'
import { isValidElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const DET = '11111111-1111-4111-8111-111111111111'
const OTHER_DET = '33333333-3333-4333-8333-333333333333'
const MINE = '22222222-2222-4222-8222-222222222222'
const FOREIGN = '44444444-4444-4444-8444-444444444444'
const MISSING = '55555555-5555-4555-8555-555555555555'

const mocks = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  eqs: [] as [string, unknown][],
  entryError: null as { message: string; code?: string } | null,
  getEmployeeById: vi.fn(),
  getProposal: vi.fn(),
  loadEditorContext: vi.fn(),
  augmentationReads: 0,
}))

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound') } }))
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => undefined),
  getAuthUser: vi.fn(async () => ({ id: 'user-1' })),
  getMyProfile: vi.fn(async () => ({ full_name: 'Admin Person' })),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from(table: string) {
      const eq: Record<string, unknown> = {}
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = (c: string, v: unknown) => { eq[c] = v; if (table === 'idof_entries') mocks.eqs.push([c, v]); return q }
      q.maybeSingle = async () => {
        if (table === 'detachments') return { data: { name: 'Alpha Store' }, error: null }
        if (table === 'augmentation_reports') { mocks.augmentationReads++; return { data: null, error: null } }
        if (mocks.entryError) return { data: null, error: mocks.entryError }
        const hit = mocks.rows.find((r) => Object.entries(eq).every(([k, v]) => r[k] === v))
        return { data: hit ?? null, error: null }
      }
      return q
    },
  }),
}))
vi.mock('../IdofEntryForm', () => ({ default: () => null }))
vi.mock('../actions', () => ({ createIdof: () => undefined }))
vi.mock('@/lib/employee-search', () => ({ getEmployeeById: mocks.getEmployeeById }))
vi.mock('@/lib/post-proposals/read', () => ({ getProposal: mocks.getProposal, loadEditorContext: mocks.loadEditorContext }))
vi.mock('../load-preview-data', () => ({ loadPreviewData: async () => ({ live: [], ledger: [], failed: false }) }))
vi.mock('../load-paper-trail-suggestions', () => ({ loadPaperTrailSuggestions: async () => ({ reporters: [], receivers: [] }) }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-30' }))

import NewIdofPage from './page'

const savedRow = {
  id: MINE, detachment_id: DET,
  post_assignment: 'Main Gate', shift: 'night', post_type: 'temporary', start_date: '2026-10-01', end_date: '2026-10-31',
  mon_ds_count: 3,
  request_date: '2026-09-28', idof_number: 'IDOF-0042', idof_type: 'regular',
  reported_by: 'Juan', reported_by_employee_id: 'emp-1', reported_date: '2026-09-29',
  received_by: 'Maria', received_date: '2026-09-30',
  accounting_informed_at: '2026-10-02', accounting_confirmed_at: null,
  remarks: 'Per memo', photo_urls: ['https://example.test/a.jpg'],
}

// The page returns a plain element tree; find the (mocked) form element in it.
function findForm(node: ReactNode): { key: string | null; props: Record<string, unknown> } | null {
  if (!isValidElement(node)) return null
  const el = node as { key: string | null; props: Record<string, unknown> }
  if (typeof el.props.detachmentId === 'string' && 'defaultValues' in el.props) return { key: el.key, props: el.props }
  const kids = el.props.children as ReactNode
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const hit = findForm(k)
    if (hit) return hit
  }
  return null
}

async function render(sp: Record<string, string> = {}) {
  const el = await NewIdofPage({ params: Promise.resolve({ id: DET }), searchParams: Promise.resolve(sp) })
  return { form: findForm(el)!, html: renderToStaticMarkup(el) }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.rows = [savedRow, { ...savedRow, id: FOREIGN, detachment_id: OTHER_DET, idof_number: 'FOREIGN-1' }]
  mocks.eqs = []
  mocks.entryError = null
  mocks.augmentationReads = 0
  mocks.getEmployeeById.mockResolvedValue({ full_name: 'Juan Dela Cruz' })
})

describe('new IDOF page — ?fromIdof= (save and add another)', () => {
  it('without fromIdof: blank form, plain heading, key "blank"', async () => {
    const { form, html } = await render()
    expect(form.props.defaultValues).toBeUndefined()
    expect(form.key).toBe('blank')
    expect(html).toContain('New Authorized Manhour')
    expect(html).not.toContain('same paperwork')
    expect(mocks.eqs).toEqual([])
  })

  it('a valid id on this detachment prefills ONLY the paperwork, adds the heading suffix and keys the form on it', async () => {
    const { form, html } = await render({ fromIdof: MINE })
    expect(form.key).toBe(MINE)
    expect(html).toContain('New Authorized Manhour (same paperwork as the last one)')
    expect(form.props.defaultValues).toEqual({
      request_date: '2026-09-28', idof_number: 'IDOF-0042', idof_type: 'regular',
      reported_by: 'Juan', reported_by_employee_id: 'emp-1', reported_date: '2026-09-29',
      received_by: 'Maria', received_date: '2026-09-30',
      remarks: 'Per memo', photo_urls: ['https://example.test/a.jpg'],
    })
    expect(form.props.reportedByLabel).toBe('Juan Dela Cruz')
    expect(mocks.getEmployeeById).toHaveBeenCalledWith('emp-1')
  })

  it('reads the entry scoped by id AND this detachment', async () => {
    await render({ fromIdof: MINE })
    expect(mocks.eqs).toEqual([['id', MINE], ['detachment_id', DET]])
  })

  it('an id from another detachment is ignored: blank form, no suffix', async () => {
    const { form, html } = await render({ fromIdof: FOREIGN })
    expect(form.props.defaultValues).toBeUndefined()
    expect(html).not.toContain('same paperwork')
    expect(html).not.toContain('FOREIGN-1')
  })

  it('a missing id is ignored', async () => {
    const { form, html } = await render({ fromIdof: MISSING })
    expect(form.props.defaultValues).toBeUndefined()
    expect(html).not.toContain('same paperwork')
  })

  it('a non-uuid value is ignored without querying', async () => {
    const { form } = await render({ fromIdof: 'not-a-uuid' })
    expect(form.props.defaultValues).toBeUndefined()
    expect(mocks.eqs).toEqual([])
  })

  it('a failed read degrades to a blank form instead of an error page', async () => {
    mocks.entryError = { message: 'boom', code: 'XX000' }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { form } = await render({ fromIdof: MINE })
    expect(form.props.defaultValues).toBeUndefined()
  })

  it('is never combined with another prefill source: fromDq / fromAugmentation / fromProposal are ignored', async () => {
    const { form, html } = await render({
      fromIdof: MINE, fromDq: '1', shift: 'night', req: '2', hours: '12', start: '2026-10-05',
      fromAugmentation: 'aug-1', fromProposal: 'prop-1',
    })
    expect(Object.keys(form.props.defaultValues as object).sort()).toEqual([
      'idof_number', 'idof_type', 'photo_urls', 'received_by',
      'received_date', 'remarks', 'reported_by', 'reported_by_employee_id', 'reported_date', 'request_date',
    ])
    expect(html).not.toContain('store-shifts')
    expect(mocks.augmentationReads).toBe(0)
    expect(mocks.getProposal).not.toHaveBeenCalled()
    expect(mocks.loadEditorContext).not.toHaveBeenCalled()
  })

  it('keeps a valid next for the form and drops an invalid one', async () => {
    const next = `/dashboard/admin/clients/detachments/${DET}/posts`
    expect((await render({ fromIdof: MINE, next })).form.props.nextPath).toBe(next)
    expect((await render({ fromIdof: MINE, next: 'https://evil.example' })).form.props.nextPath).toBeNull()
  })

  it('two consecutive add-anothers get different keys (the form remounts)', async () => {
    const second = '66666666-6666-4666-8666-666666666666'
    mocks.rows.push({ ...savedRow, id: second, idof_number: 'IDOF-0043' })
    const a = await render({ fromIdof: MINE })
    const b = await render({ fromIdof: second })
    expect(a.form.key).not.toBe(b.form.key)
    expect((b.form.props.defaultValues as { idof_number: string }).idof_number).toBe('IDOF-0043')
  })
})

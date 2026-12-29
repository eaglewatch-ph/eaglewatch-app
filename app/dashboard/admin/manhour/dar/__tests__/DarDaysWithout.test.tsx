// The "Days without DAR" dashboard surface: column, hero tile + filter, selection scoping,
// filter chrome and the extra realtime channel. The numbers come from SQL (Task 1/4); these
// tests pin how the UI shows and filters them.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const { sendDc, requestIdof, grantIds, toggleBulk, downloadSpy, search, pathname, writeParamsSpy, channelOn, channelSpy, removeChannel, refresh } = vi.hoisted(() => ({
  sendDc: vi.fn(),
  requestIdof: vi.fn(),
  grantIds: { current: [] as string[] },
  toggleBulk: vi.fn(),
  downloadSpy: vi.fn(),
  search: { current: '' },
  pathname: '/dashboard/admin/manhour/dar',
  writeParamsSpy: vi.fn(),
  channelOn: vi.fn(),
  channelSpy: vi.fn(),
  removeChannel: vi.fn(),
  refresh: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search.current),
  usePathname: () => pathname,
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('next/link', () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => <a href={href} {...rest}>{children}</a>,
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    writeParams: (fn: (p: URLSearchParams) => void) => {
      const next = new URLSearchParams(search.current)
      fn(next)
      writeParamsSpy(next.toString())
    },
    // Pending-aware href builder: same contract as the real hook, built from the current query.
    hrefWith: (fn: (p: URLSearchParams) => void) => {
      const next = new URLSearchParams(search.current)
      fn(next)
      const q = next.toString()
      return q ? `${pathname}?${q}` : pathname
    },
  }),
}))
vi.mock('@/lib/share-or-download', () => ({ download: (...a: unknown[]) => downloadSpy(...a) }))
vi.mock('../dar-dashboard-actions', () => ({
  bulkSendDcReminder: (...a: unknown[]) => sendDc(...a),
  bulkRequestIdofReview: (...a: unknown[]) => requestIdof(...a),
}))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/dar-enrollment-action', () => ({
  toggleDarEnrollmentBulk: (...a: unknown[]) => toggleBulk(...a),
}))
vi.mock('../DarRowActions', () => ({ DarRowActions: () => null }))
vi.mock('../DarReadinessBanner', () => ({ DarReadinessBanner: () => null }))
vi.mock('../DarComplianceBand', () => ({ DarComplianceBand: () => null }))
vi.mock('../DarAuditDrawer', () => ({ DarAuditDrawer: () => null }))
vi.mock('../BulkGrantCoverageDialog', () => ({
  BulkGrantCoverageDialog: ({ detachmentIds }: { detachmentIds: string[] }) => { grantIds.current = detachmentIds; return null },
}))
vi.mock('../DarDashboardRealtime', () => ({ DarDashboardRealtime: () => null }))
vi.mock('../DarColumnToggles', () => ({ DarColumnToggles: () => null }))
vi.mock('@/components/ui/ViewToggle', () => ({ default: () => null }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))
vi.mock('@/lib/use-card-columns', () => ({ useCardColumns: () => [3, vi.fn()] }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    channel: (name: string) => {
      const ch = { name, on: (...a: unknown[]) => { channelOn(name, ...a); return ch }, subscribe: () => ch }
      channelSpy(name)
      return ch
    },
    removeChannel: (c: unknown) => removeChannel(c),
  }),
}))

import { DarDashboardTable } from '../DarDashboardTable'
import { DarHeroStats } from '../DarHeroStats'
import { DarDashboardClient } from '../DarDashboardClient'
import { DarFilters } from '../DarFilters'
import { DarDashboardRealtime } from '../DarDashboardRealtime'
import { computeDarReadiness } from '@/lib/dar/readiness'
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows'

const TODAY = '2026-10-08'

const row = (over: Partial<DarDashboardRow>): DarDashboardRow => ({
  detachment_id: 'd1', detachment_name: 'Store One', client_id: null, store_group: null, group_label: null,
  client_label: null, is_dar_enabled: true, dar_owns_hours_from: null, dar_hours_owned_today: false,
  batch_id: null, batch_number: null, payroll_period: null, dmc_deadline_label: '—', dmc_overdue: false,
  payroll_release_label: '—', dar_status: 'not_started', submitted_at: null, submitted_by_name: null,
  mismatch_ds: null, mismatch_ns: null, total_active_posts: 0, posts_in_roster: 0, hidden_posts_count: 0,
  supervisors_count: 1, active_coverage_count: 0, supervisor_warning: false, can_open_count: 1,
  readiness: computeDarReadiness({
    activePosts: 0, supervisors: [{ status: 'on_duty', user_id: 'u1', linked_user_ids: null }], coverers: [], hasDutyWindows: true,
  }),
  completion_pct: null, completion_mode: null, pool_integrity_days: null,
  days_without: null, days_without_state: 'not_counted', never_filed: false, parent_detachment_id: null,
  ...over,
})
const counted = (id: string, n: number | null, over: Partial<DarDashboardRow> = {}) =>
  row({ detachment_id: id, detachment_name: `Det ${id}`, days_without: n, days_without_state: 'counted', ...over })

beforeEach(() => { search.current = ''; grantIds.current = []; sendDc.mockResolvedValue({ ok: true, count: 2 }); requestIdof.mockResolvedValue({ ok: true, count: 2 }); toggleBulk.mockResolvedValue({ ok: true, count: 1, already: 0, noPosts: 0 }) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

const tileValue = (label: string) =>
  screen.getAllByText(label).find(e => e.className.includes('uppercase'))!.previousElementSibling!.textContent

const WARNING = "Days without DAR couldn't be loaded — refresh to try again."

describe('Days without DAR column', () => {
  const mount = (rows: DarDashboardRow[], view: 'table' | 'cards' = 'table') =>
    render(
      <DarDashboardTable rows={rows} view={view} selected={new Set()} onToggleOne={() => {}} onToggleAll={() => {}}
        onOpenAudit={() => {}} today={TODAY} />,
    )

  describe.each(['table', 'cards'] as const)('%s view', (view) => {
    it('4 days is red; 2 days amber; 1 day plain', () => {
      mount([counted('a', 4), counted('b', 2), counted('c', 1)], view)
      expect(screen.getByText('4 days').className).toContain('red')
      expect(screen.getByText('2 days').className).toContain('amber')
      const plain = screen.getByText('1 day')
      expect(plain.className).not.toContain('red')
      expect(plain.className).not.toContain('amber')
    })

    it('severity is also said in words: red = critical, amber = warning, plain = nothing', () => {
      mount([counted('a', 4), counted('b', 2), counted('c', 1)], view)
      expect(screen.getByText('4 days').textContent).toBe('4 days (critical)')
      expect(screen.getByText('2 days').textContent).toBe('2 days (warning)')
      expect(screen.getByText('1 day').textContent).toBe('1 day')
      expect(screen.getByText('(critical)')).toHaveClass('sr-only')
    })

    it('"can\'t file" has no tone; never filed has no tone and no number', () => {
      mount([row({ detachment_id: 'a', days_without_state: 'cannot_file' }), counted('b', null, { never_filed: true })], view)
      for (const t of ["can't file", 'never filed']) {
        const el = screen.getByText(t)
        expect(el.className).not.toMatch(/red|amber/)
      }
    })

    it('a not-enrolled row shows "—"', () => {
      mount([row({ is_dar_enabled: false })], view)
      if (view === 'table') {
        const cell = document.querySelector('td.col-days-without')
        expect(cell).not.toBeNull()
        expect(cell!.textContent).toBe('—')
      } else {
        expect(screen.queryByText('Days without DAR')).toBeNull()
      }
    })

    it('an unavailable row shows "?" with a "Couldn\'t load — refresh" title', () => {
      mount([row({ days_without_state: 'unavailable' })], view)
      expect(screen.getByText('?')).toHaveAttribute('title', "Couldn't load — refresh")
      expect(screen.getByLabelText("Couldn't load — refresh")).toHaveTextContent('?')
    })
  })

  it('the table header carries the hide-able column class', () => {
    mount([counted('a', 1)])
    expect(document.querySelector('th.col-days-without')?.textContent).toBe('Days without DAR')
  })

  it('the card view labels the value "Days without DAR"', () => {
    mount([counted('a', 4)], 'cards')
    expect(screen.getByText('Days without DAR')).toBeInTheDocument()
  })
})

describe('Days without DAR hero tile', () => {
  const rows = [
    counted('a', 5), counted('b', 3), counted('c', 2),
    row({ detachment_id: 's', parent_detachment_id: 'a' }), // sub-detachment: not_counted
    counted('legacy', null, { never_filed: true }),         // never filed: not matched by the filter
  ]
  const tile = () => screen.getByRole('link', { name: /Sites ≥3 days without DAR/ })

  it('counts sites at or above 3 days from ALL rows (sub-detachments and never-filed excluded)', () => {
    render(<DarHeroStats rows={rows} />)
    expect(within(tile()).getByText('2')).toBeInTheDocument()
  })

  it('is a link whose href adds without=3 and keeps the other params', () => {
    search.current = 'date=2026-10-01&batch=2'
    render(<DarHeroStats rows={rows} />)
    const href = tile().getAttribute('href')!
    expect(href.startsWith(`${pathname}?`)).toBe(true)
    const q = new URLSearchParams(href.split('?')[1])
    expect(q.get('without')).toBe('3')
    expect(q.get('date')).toBe('2026-10-01')
    expect(q.get('batch')).toBe('2')
    expect(tile()).not.toHaveAttribute('aria-current')
  })

  it('when active it is marked current, its href removes the param, and the number does not change', () => {
    search.current = 'date=2026-10-01&without=3'
    render(<DarHeroStats rows={rows} withoutActive />)
    expect(tile()).toHaveAttribute('aria-current', 'true')
    const href = tile().getAttribute('href')!
    expect(href).toBe(`${pathname}?date=2026-10-01`)
    expect(within(tile()).getByText('2')).toBeInTheDocument()
  })

  it('with only the filter param, the cleared href is the bare path', () => {
    search.current = 'without=3'
    render(<DarHeroStats rows={rows} withoutActive />)
    expect(tile().getAttribute('href')).toBe(pathname)
  })

  it('the four existing tiles still count every row', () => {
    render(<DarHeroStats rows={[counted('a', 5, { dar_status: 'submitted' }), counted('b', 0, { dar_status: 'draft' })]} withoutActive />)
    expect(tileValue('Submitted')).toBe('1')
    expect(tileValue('Draft')).toBe('1')
  })

  it('unavailable rows: the tile shows "—" and one warning line', () => {
    render(<DarHeroStats rows={[row({ days_without_state: 'unavailable' }), row({ detachment_id: 'x', days_without_state: 'unavailable' })]} />)
    expect(within(tile()).getByText('—')).toBeInTheDocument()
    expect(screen.getAllByText(WARNING)).toHaveLength(1)
  })

  it('is red-tinted only when at least one site qualifies; 0 and unavailable stay neutral', () => {
    const { unmount } = render(<DarHeroStats rows={rows} />)
    expect(tile().className).toContain('red')
    unmount()
    render(<DarHeroStats rows={[counted('a', 1)]} />)
    expect(tile().className).not.toContain('red')
    cleanup()
    render(<DarHeroStats rows={[row({ days_without_state: 'unavailable' })]} />)
    expect(tile().className).not.toContain('red')
  })

  it('builds its href from the pending-aware hrefWith, not from useSearchParams', async () => {
    // hrefWith is the real hook's contract: what the URL is BECOMING. Prove the tile defers to it.
    const mod = await import('@/lib/use-url-params')
    const spy = vi.spyOn(mod, 'useUrlParams').mockReturnValue({
      readParams: () => new URLSearchParams(), writeParams: vi.fn(),
      hrefWith: (fn: (p: URLSearchParams) => void) => { const p = new URLSearchParams('status=draft'); fn(p); return `/x?${p}` },
    })
    render(<DarHeroStats rows={rows} />)
    expect(tile().getAttribute('href')).toBe('/x?status=draft&without=3')
    spy.mockRestore()
  })

  it('shows no warning when nothing is unavailable', () => {
    render(<DarHeroStats rows={rows} />)
    expect(screen.queryByText(WARNING)).toBeNull()
  })
})

describe('DarDashboardClient with the without filter', () => {
  const rows = [
    counted('red1', 4), counted('red2', 3), counted('amber', 2), counted('zero', 0),
    row({ detachment_id: 'sub', detachment_name: 'Det sub', parent_detachment_id: 'red1' }),
    counted('legacy', null, { never_filed: true }),
  ]
  const ui = (withoutMin: number | null, over: Partial<{ rows: DarDashboardRow[] }> = {}) => (
    <DarDashboardClient rows={over.rows ?? rows} initialFilters={{ date: '2026-10-01' } as never} canEdit canEditClients
      today={TODAY} withoutMin={withoutMin} />
  )
  const shown = () => screen.queryAllByText(/^Det (red1|red2|amber|zero|sub|legacy)$/).map(e => e.textContent)
  const selectAll = () => fireEvent.click(screen.getAllByLabelText('Select all enrolled rows')[0])

  it('without the filter every row is listed', () => {
    render(ui(null))
    expect(shown()).toHaveLength(6)
  })

  it('withoutMin = 3 lists only counted rows at or above 3; the hero tile still counts all rows', () => {
    render(ui(3))
    expect(shown().sort()).toEqual(['Det red1', 'Det red2'])
    expect(within(screen.getByRole('link', { name: /Sites ≥3 days without DAR/ })).getByText('2')).toBeInTheDocument()
    // The four existing tiles count all six enrolled rows (not_started): 6, not 2.
    expect(tileValue('Not started')).toBe('6')
  })

  it('Select All selects only visible rows and a bulk action receives only those ids', async () => {
    render(ui(3))
    selectAll()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Bulk enroll' }))
    await dialog()
    fireEvent.click(await dialogBtn('Un-enroll'))
    await waitFor(() => expect(toggleBulk).toHaveBeenCalledTimes(1))
    expect([...toggleBulk.mock.calls[0][0]].sort()).toEqual(['red1', 'red2'])
  })

  it.each([
    ['Send DC reminder', 'Send', () => sendDc],
    ['Request IDOF review', 'Request', () => requestIdof],
  ])('"%s" receives only the visible selected ids (a selection made unfiltered, then filtered)', async (trigger, confirm, spy) => {
    const { rerender } = render(ui(null))
    selectAll()
    rerender(ui(3))
    fireEvent.click(screen.getByRole('button', { name: trigger }))
    await dialog()
    fireEvent.click(await dialogBtn(confirm))
    await waitFor(() => expect(spy()).toHaveBeenCalledTimes(1))
    expect([...(spy().mock.calls[0][0] as string[])].sort()).toEqual(['red1', 'red2'])
  })

  it('"Grant coverage…" opens the dialog with only the visible selected ids', () => {
    const { rerender } = render(ui(null))
    selectAll()
    rerender(ui(3))
    fireEvent.click(screen.getByRole('button', { name: 'Grant coverage…' }))
    expect([...grantIds.current].sort()).toEqual(['red1', 'red2'])
  })

  it('a selection made unfiltered, then filtered, keeps only still-visible ids and does not come back', () => {
    const { rerender } = render(ui(null))
    selectAll()
    expect(screen.getByText('6 selected')).toBeInTheDocument()
    rerender(ui(3))
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    rerender(ui(null))
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('the selected-row CSV has only visible rows and the two Days without DAR columns', async () => {
    render(ui(3))
    selectAll()
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    expect(downloadSpy).toHaveBeenCalledTimes(1)
    const blob = downloadSpy.mock.calls[0][0] as Blob
    const text = await blob.text()
    const [header, ...lines] = text.split('\r\n')
    const cols = header.split(',')
    expect(cols).toContain('Days without DAR')
    expect(cols).toContain('Days without DAR (status)')
    expect(lines).toHaveLength(2)
    const iNum = cols.indexOf('Days without DAR')
    const iStatus = cols.indexOf('Days without DAR (status)')
    const byName = Object.fromEntries(lines.map(l => { const c = l.split(','); return [c[0], [c[iNum], c[iStatus]]] }))
    expect(byName['Det red1']).toEqual(['4', '4 days'])
    expect(byName['Det red2']).toEqual(['3', '3 days'])
  })

  it('CSV: a sub-detachment is blank/"—", never filed has no number, unavailable is blank/"?"', async () => {
    render(ui(null, { rows: [
      row({ detachment_id: 'sub', detachment_name: 'Det sub', parent_detachment_id: 'x' }),
      counted('legacy', null, { never_filed: true }),
      row({ detachment_id: 'u', detachment_name: 'Det u', days_without_state: 'unavailable' }),
    ] }))
    selectAll()
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    const text = await (downloadSpy.mock.calls[0][0] as Blob).text()
    const [header, ...lines] = text.split('\r\n')
    const cols = header.split(',')
    const pick = (name: string) => { const c = lines.find(l => l.startsWith(name))!.split(','); return [c[cols.indexOf('Days without DAR')], c[cols.indexOf('Days without DAR (status)')]] }
    expect(pick('Det sub')).toEqual(['', '—'])
    expect(pick('Det legacy')).toEqual(['', 'never filed'])
    expect(pick('Det u')).toEqual(['', '?'])
  })

  it('unavailable data with the filter on: an empty table with the warning, not "no sites"', () => {
    render(ui(3, { rows: [row({ detachment_id: 'u', detachment_name: 'Det u', days_without_state: 'unavailable' })] }))
    expect(shown()).toEqual([])
    // hero line + the empty-table line
    expect(screen.getAllByText(WARNING).length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText('No rows match the current filters.')).toBeNull()
  })

  it('the filter matches nothing and data is fine: says so', () => {
    render(ui(3, { rows: [counted('a', 1)] }))
    expect(screen.getByText('No sites are 3 or more days without a DAR.')).toBeInTheDocument()
  })
})

describe('DarFilters and the without param', () => {
  const clearAll = () => fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))

  it('lists "≥3 days without DAR" in the active-filter summary', () => {
    search.current = 'without=3'
    render(<DarFilters currentDate="2026-10-01" today={TODAY} />)
    expect(screen.getByText('≥3 days without DAR')).toBeInTheDocument()
  })

  it('ignores any other value of without', () => {
    search.current = 'without=7'
    render(<DarFilters currentDate="2026-10-01" today={TODAY} />)
    expect(screen.queryByText('≥3 days without DAR')).toBeNull()
  })

  it.each([
    ['alone', 'without=3'],
    ['with status', 'without=3&status=draft'],
    ['with batch', 'batch=2&without=3'],
    ['with everything', 'date=2026-10-01&batch=2&status=draft&client=generic&enrollment=all&detachment=x&without=3'],
  ])('Clear all removes without (%s)', (_n, qs) => {
    search.current = qs
    render(<DarFilters currentDate="2026-10-01" today={TODAY} />)
    clearAll()
    expect(writeParamsSpy).toHaveBeenCalledWith('')
  })
})

describe('DarDashboardRealtime', () => {
  // The Client tests above stub the component; here the real one runs against the mocked supabase client.
  const actual = () => vi.importActual<typeof import('../DarDashboardRealtime')>('../DarDashboardRealtime')
  // The realtime refresh is silent and probed (useSafeRefresh): it lands after /api/public/ping answers.
  afterEach(() => { resetSafeRefresh(); vi.unstubAllGlobals() })

  it('adds a 4th dar_entries subscription for filings of any date, and removes all four on cleanup', async () => {
    const { DarDashboardRealtime } = await actual()
    const { unmount } = render(<DarDashboardRealtime date="2026-10-01" detachmentIds={['a']} />)
    expect(channelSpy).toHaveBeenCalledTimes(4)
    const filings = channelOn.mock.calls.filter(c => (c[2] as { filter?: string }).filter === 'draft_or_submitted=in.(submitted,amended)')
    // INSERT + UPDATE, never '*': realtime does not apply column filters to DELETE.
    expect(filings.map(c => (c[2] as { event: string }).event).sort()).toEqual(['INSERT', 'UPDATE'])
    for (const f of filings) {
      expect(f[2]).toMatchObject({ schema: 'public', table: 'dar_entries' })
      expect((f[2] as Record<string, unknown>).filter).not.toContain('work_date')
    }
    unmount()
    expect(removeChannel).toHaveBeenCalledTimes(4)
  })

  it('shares the 600 ms debounce with the other channels', async () => {
    const { DarDashboardRealtime } = await actual()
    stubPing()
    vi.useFakeTimers()
    try {
      render(<DarDashboardRealtime date="2026-10-01" detachmentIds={['a']} />)
      const filingCb = channelOn.mock.calls.find(c => (c[2] as { filter?: string }).filter?.startsWith('draft_or_submitted'))![3] as () => void
      const dateCb = channelOn.mock.calls.find(c => (c[2] as { filter?: string }).filter === 'work_date=eq.2026-10-01')![3] as () => void
      const updateCb = channelOn.mock.calls.find(c => (c[2] as { event?: string; filter?: string }).event === 'UPDATE' && (c[2] as { filter?: string }).filter?.startsWith('draft_or_submitted'))![3] as () => void
      filingCb(); dateCb(); updateCb()
      vi.advanceTimersByTime(599)
      expect(refresh).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      await vi.advanceTimersByTimeAsync(0)
      expect(refresh).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it('a burst with the server unreachable → no refresh (the probe fails)', async () => {
    const { DarDashboardRealtime } = await actual()
    stubPing({ reachable: false })
    vi.useFakeTimers()
    try {
      render(<DarDashboardRealtime date="2026-10-01" detachmentIds={['a']} />)
      const cb = channelOn.mock.calls.find(c => (c[2] as { filter?: string }).filter === 'work_date=eq.2026-10-01')![3] as () => void
      cb()
      await vi.advanceTimersByTimeAsync(700)
      expect(refresh).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })
})

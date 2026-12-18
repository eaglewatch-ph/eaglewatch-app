// @vitest-environment jsdom
// Renewals filters (Document -> the Overview's ?types=, Detachment -> ?rdet=, SA group -> ?rsagroup=): a filter change sends both pagers back to page 1 (a narrower list can be
// shorter than the page the admin was on, which used to land on an empty table), and a pager click moves only its own list.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

const h = vi.hoisted(() => ({ base: '', write: vi.fn(), bulk: vi.fn(async (..._a: unknown[]) => ({ ok: true, approved: 1, alreadyCurrent: 0, failed: [] })) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ readParams: () => new URLSearchParams(h.base), hrefWith: (fn?: (sp: URLSearchParams) => void) => { const sp = new URLSearchParams(h.base); fn?.(sp); return '?' + sp.toString() }, writeParams: h.write }) }))
vi.mock('@/lib/employees/documents', () => ({ getDocumentSignedUrl: vi.fn() }))
vi.mock('../actions', () => ({ approveRenewal: vi.fn(), rejectRenewal: vi.fn(), bulkApproveRenewals: h.bulk, reopenRenewal: vi.fn() }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: (p: { onChange: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => p.onChange({ id: 'det-9' })}>pick detachment</button>
  ),
}))

import RenewalsQueueClient from '../RenewalsQueueClient'

const row = {
  id: 's1', guardName: 'Synthetic Guard', guardCode: 'G-1', employeeId: 'emp-1', detachmentName: 'Det A',
  docLabel: 'NBI Clearance', docKey: 'medical_cert', oldExpiry: '2026-01-01', proposedExpiry: '2028-01-01', approvedExpiry: null,
  issueDate: null, documentNumber: 'N-1', filePath: 'emp-1/nbi/scan.pdf', fileName: 'nbi-scan.pdf', mimeType: 'application/pdf',
  submittedAt: '2026-11-01T01:00:00Z', submittedByName: 'Sup', status: 'pending', rejectedReason: null, decidedAt: null, decidedByName: null,
  selfSubmitted: false, dateWarning: null, lapsedBeforeReview: false, hardCopyPromisedBy: null, hardCopyPromiseKind: null,
  hardCopyCollectedOn: null, hardCopyPromiserRole: null, rev: 1,
}
const NO_FILTERS = { docTypes: '', docActive: false, detachmentId: '', detachmentLabel: '' }
const tree = (docFilters: Partial<typeof NO_FILTERS> & { legacyDocLabel?: string } = {}) => (
  <RenewalsQueueClient
    pending={[row as never]} pendingTotal={640} pendingPage={4} pendingPageSize={15}
    decided={[]} decidedTotal={0} decidedPage={2} decidedPageSize={15} decidedPageSizeOptions={[10, 15, 25, 50, 100]} decidedSort={null as never}
    canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
    filters={{ ...NO_FILTERS, ...docFilters, saGroupOptions: [{ key: 'sa:c1:k1', label: 'Chain A · SA One' }, { key: 'sa:c1:k2', label: 'Chain A · SA Two' }] }}
  />
)
const mount = () => render(tree())
/** Runs the last write's mutator over a URL that sits on page 5 of pending and page 3 of history. */
function lastWrite() {
  const sp = new URLSearchParams('tab=renewals&ppage=4&rpage=2')
  h.write.mock.calls.at(-1)![0](sp)
  return sp
}

afterEach(() => { cleanup(); h.write.mockClear(); h.base = '' })

const emptyProps = {
  pending: [], pendingTotal: 0, pendingPage: 0, pendingPageSize: 15, decided: [], decidedTotal: 0, decidedPage: 0, decidedPageSize: 15,
  decidedPageSizeOptions: [10, 15, 25, 50, 100], decidedSort: null as never, canEdit: true, nowMs: Date.parse('2026-11-05T00:00:00Z'), today: '2026-11-05',
  filters: NO_FILTERS,
}

describe('the waiting list when the read fails or finds nothing', () => {
  // Catches: a failed read of the waiting list printed as the all-clear 'No renewals waiting' (the list loader used to answer an empty page on error).
  it('a failed read says it could not load, offers Retry, and never prints the all-clear', () => {
    render(<RenewalsQueueClient {...emptyProps} pendingLoadFailed />)
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the renewals waiting")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText(/No renewals waiting/)).toBeNull()
    expect(screen.getByRole('heading', { name: /Awaiting verification/ }).textContent).not.toContain('(0)')
  })

  it('nothing waiting and no filter is the plain empty state; with a filter it is a no-match state whose Clear filters keeps the tab', () => {
    const { unmount } = render(<RenewalsQueueClient {...emptyProps} />)
    expect(screen.getByText(/No renewals waiting\./)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
    unmount()
    render(<RenewalsQueueClient {...emptyProps} filters={{ ...NO_FILTERS, docTypes: 'police_clearance', docActive: true }} />)
    expect(screen.getByText('No renewals waiting for these filters.')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' }).at(-1)!) // the empty state's own button, under the filter bar's
    const sp = new URLSearchParams('tab=renewals&types=police_clearance&rdoc=police_clearance&rdet=d&rsagroup=sa:c1:k1&remp=e&guard=g&detachment=x&ppage=3')
    h.write.mock.calls.at(-1)![0](sp)
    expect([sp.get('tab'), sp.get('types'), sp.get('rdoc'), sp.get('rdet'), sp.get('rsagroup'), sp.get('remp'), sp.get('guard'), sp.get('detachment'), sp.get('ppage')])
      .toEqual(['renewals', null, null, null, null, null, null, null, null])
  })
  // Catches: a cross-tab ?detachment= alone (no rdoc/rdet/guard) printed the plain 'No renewals waiting' all-clear with no way to clear the filter.
  it('only the cross-tab detachment filter active and nothing waiting is a no-match state whose Clear filters drops it', () => {
    render(<RenewalsQueueClient {...emptyProps} filterDetachment />)
    expect(screen.getByText('No renewals waiting for these filters.')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]) // the History list's empty state has the same button
    const sp = new URLSearchParams('tab=renewals&detachment=x&ppage=2')
    h.write.mock.calls.at(-1)![0](sp)
    expect([sp.get('tab'), sp.get('detachment'), sp.get('ppage')]).toEqual(['renewals', null, null])
  })
})

describe('the History list when the read fails or finds nothing', () => {
  // Catches: a failed History read printed as the all-clear "No decided submissions yet" (the loader answered an empty page on error).
  it('a failed read says it could not load, offers Retry, hides the count and never prints the all-clear', () => {
    render(<RenewalsQueueClient {...emptyProps} historyLoadFailed />)
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the renewal history")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText(/No decided submissions yet/)).toBeNull()
    expect(screen.getByRole('heading', { name: /History/ }).textContent).not.toContain('(0)')
  })

  it('a failed addresses-to-check read names that list, not the history', () => {
    render(<RenewalsQueueClient {...emptyProps} waitingMode waitingCount={3} historyLoadFailed />)
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the addresses to check")
    expect(screen.queryByText(/No addresses to check/)).toBeNull()
    expect(screen.queryByText(/the filters above don’t narrow this list/)).toBeNull()
  })

  // Catches: an approver reading the addresses-to-check list as filtered by the Document / Detachment / SA group filters above it (the RPC takes none), so a guard out of the filter looks missing.
  it('the addresses-to-check view says the filters do not narrow it, with or without rows; the History view does not', () => {
    const note = /All guards and documents, newest decision first — the filters above don’t narrow this list\./
    const { unmount } = render(<RenewalsQueueClient {...emptyProps} waitingMode waitingCount={0} />)
    expect(screen.getByText(note)).toBeTruthy()
    unmount()
    render(<RenewalsQueueClient {...emptyProps} />)
    expect(screen.queryByText(note)).toBeNull()
  })
})

describe('the guard filter chip', () => {
  // Catches: 'Show all' beside 'Showing only <guard>' dropped only the legacy ?remp=, so a guard filter from the canonical ?guard= survived the click.
  it('Show all drops the canonical guard filter as well as the legacy one and keeps the tab', () => {
    h.base = 'tab=renewals&guard=g&remp=r&rpage=2'
    render(<RenewalsQueueClient {...emptyProps} filterGuard={{ id: 'g', name: 'Synthetic Guard' }} />)
    const href = screen.getByRole('link', { name: 'Show all' }).getAttribute('href')!
    const sp = new URLSearchParams(href.slice(1))
    expect([sp.get('tab'), sp.get('guard'), sp.get('remp'), sp.get('rpage')]).toEqual(['renewals', null, null, null])
  })
})

describe('renewals filters', () => {
  // Catches: the picker writing the old single-key ?rdoc= (a pick on Renewals would not reach Overview) or leaving a legacy ?rdoc= beside the new ?types=.
  it('picking a document preset writes the shared ?types=, retires the legacy ?rdoc= and resets both pagers to page 1', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'NBI, Police, Barangay' }))
    const sp = new URLSearchParams('tab=renewals&rdoc=drug_test&ppage=4&rpage=2')
    h.write.mock.calls.at(-1)![0](sp)
    expect(sp.get('types')).toBe('nbi_clearance,barangay_clearance,police_clearance')
    expect(sp.get('rdoc')).toBeNull()
    expect(sp.get('ppage')).toBeNull()
    expect(sp.get('rpage')).toBeNull()
  })

  // Catches: the All preset leaving ?types= on the URL (the Overview's full selection has no param), so "All docs" would still narrow.
  it('the All docs preset removes ?types=', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'All docs' }))
    const sp = new URLSearchParams('tab=renewals&types=drug_test')
    h.write.mock.calls.at(-1)![0](sp)
    expect(sp.get('types')).toBeNull()
  })

  // Catches: a second document toggle made before the first navigation lands (and before the parent renders again) being built from the old selection,
  // so it re-ticks the document the first one removed: the picker must repaint at once from its own copy.
  it('two quick document toggles both stick, with no render in between', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: /^Documents:/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Drug/ }))
    const sp1 = new URLSearchParams('tab=renewals'); h.write.mock.calls.at(-1)![0](sp1)
    expect(sp1.get('types')).not.toContain('drug_test')
    expect((screen.getByRole('checkbox', { name: /Drug/ }) as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getByRole('checkbox', { name: /Neuro/ }))
    const sp2 = new URLSearchParams(sp1.toString()); h.write.mock.calls.at(-1)![0](sp2)
    expect(sp2.get('types')).not.toContain('drug_test')
    expect(sp2.get('types')).not.toContain('neuro_psych')
  })

  // Catches: Clear filters (the filter bar's and the empty state's) writing the URL but leaving the picker's own copy of the pick, so it still shows the
  // cleared document until the server answers, and the Overview restoring the old remembered pick.
  it('Clear filters after a document pick shows All docs at once and remembers it', () => {
    localStorage.clear()
    render(<RenewalsQueueClient {...emptyProps} filters={{ ...NO_FILTERS, docTypes: 'drug_test', docActive: true }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Drug test' }))
    expect(screen.getByRole('button', { name: 'Drug test' }).getAttribute('aria-pressed')).toBe('true')
    expect(localStorage.getItem('ef-ranked-type-view')).toBe('drug')
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' }).at(-1)!) // the empty state's own button (clearFilters)
    expect(screen.getByRole('button', { name: 'All docs' }).getAttribute('aria-pressed')).toBe('true')
    expect(localStorage.getItem('ef-ranked-type-view')).toBe('all')
  })

  // Catches: Reset on a legacy ?rdoc= document outside the grid sending the lists to All docs instead of back to that document.
  it('Reset on a legacy non-grid document restores that ?rdoc=', () => {
    h.base = 'tab=renewals&rdoc=ntc_permit'
    render(tree({ docActive: true, legacyDocLabel: 'NTC Permit' }))
    fireEvent.click(screen.getByRole('button', { name: /^Documents:/ }))
    expect((screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /Drug/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    const sp = new URLSearchParams('tab=renewals&types=lesc'); h.write.mock.calls.at(-1)![0](sp)
    expect(sp.get('rdoc')).toBe('ntc_permit')
    expect(sp.get('types')).toBeNull()
  })

  // Catches: an empty ?types= beside a legacy ?rdoc= reading as All docs in the picker while the server (which ignores an empty types) filters to that document.
  it('an empty ?types= falls back to the legacy ?rdoc= like the server does', () => {
    h.base = 'tab=renewals&types=&rdoc=nbi_clearance'
    render(tree({ docTypes: 'nbi_clearance', docActive: true }))
    expect(screen.getByRole('button', { name: /^Documents:/ }).textContent).not.toMatch(/All/)
  })

  // Catches: Reset behaving as "All docs" (it dropped ?types=) instead of returning to the selection the page opened with.
  it('Reset returns to the opening selection, not to all documents', () => {
    h.base = 'tab=renewals&types=drug_test'
    const view = render(tree({ docTypes: 'drug_test', docActive: true }))
    fireEvent.click(screen.getByRole('button', { name: /^Documents:/ }))
    expect((screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /Neuro/ }))
    const sp = new URLSearchParams(h.base); h.write.mock.calls.at(-1)![0](sp)
    h.base = sp.toString()
    view.rerender(tree({ docTypes: 'drug_test', docActive: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    const back = new URLSearchParams(h.base); h.write.mock.calls.at(-1)![0](back)
    expect(back.get('types')).toBe('drug_test')
  })

  // Catches: a legacy ?rdoc= document outside the picker's grid showing "All docs" lit over two narrowed lists.
  it('a legacy non-grid document names itself and lights no All docs chip', () => {
    h.base = 'tab=renewals&rdoc=ntc_permit'
    render(tree({ docActive: true, legacyDocLabel: 'NTC Permit' }))
    expect(screen.getByText(/Showing only NTC Permit/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'All docs' }).getAttribute('aria-pressed')).toBe('false')
  })

  // Catches: the SA picker keeping a ?rdet= (the detachment would silently win and the SA pick look ignored), or not resetting the pagers.
  it('picking an SA group writes ?rsagroup=, drops ?rdet= and resets both pagers', () => {
    mount()
    fireEvent.change(screen.getByLabelText('SA group'), { target: { value: 'sa:c1:k2' } })
    const sp = new URLSearchParams('tab=renewals&rdet=det-1&ppage=4&rpage=2')
    h.write.mock.calls.at(-1)![0](sp)
    expect([sp.get('rsagroup'), sp.get('rdet'), sp.get('ppage'), sp.get('rpage')]).toEqual(['sa:c1:k2', null, null, null])
  })

  // Catches: the detachment pick leaving a ?rsagroup= beside it (two narrowings on one URL, only one of them drawn).
  it('picking a detachment drops ?rsagroup=', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'pick detachment' }))
    const sp = new URLSearchParams('tab=renewals&rsagroup=sa:c1:k1')
    h.write.mock.calls.at(-1)![0](sp)
    expect([sp.get('rdet'), sp.get('rsagroup')]).toEqual(['det-9', null])
  })

  // Catches: a failed SA read still drawing an SA picker whose pick could not filter anything.
  it('a failed SA read drops the SA picker and says so', () => {
    render(<RenewalsQueueClient {...emptyProps} filters={{ ...NO_FILTERS, saGroupOptions: [{ key: 'k', label: 'L' }], saGroupsError: true }} />)
    expect(screen.queryByLabelText('SA group')).toBeNull()
    expect(screen.getByText(/Couldn't check the SA groups/)).toBeTruthy()
  })

  it('picking a Detachment writes ?rdet= and resets both pagers', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'pick detachment' }))
    const sp = lastWrite()
    expect(sp.get('rdet')).toBe('det-9')
    expect(sp.get('ppage')).toBeNull()
    expect(sp.get('rpage')).toBeNull()
  })

  it('the pending pager counts the whole filtered queue, not the loaded page', () => {
    mount()
    expect(screen.getByRole('heading', { name: /Awaiting verification/ }).textContent).toContain('(640)')
    expect(within(screen.getByText(/Showing/).parentElement as HTMLElement).getByText('61')).toBeTruthy() // page 5 of 15 starts at row 61
  })

  it('sorting the pending table writes ?psort= and goes back to its first page without touching the history pager', () => {
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'Guard' })[0])
    const sp = lastWrite()
    expect(sp.get('psort')).toBe('guard:asc')
    expect(sp.get('ppage')).toBe('0')
    expect(sp.get('rpage')).toBe('2')
  })

  it('a row ticked before a filter / page change that is no longer on screen is neither counted nor bulk-approved', async () => {
    const props = {
      pendingTotal: 2, pendingPage: 0, pendingPageSize: 15, decided: [], decidedTotal: 0, decidedPage: 0, decidedPageSize: 15,
      decidedPageSizeOptions: [10, 15, 25, 50, 100], decidedSort: null as never, canEdit: true, nowMs: Date.parse('2026-11-05T00:00:00Z'), today: '2026-11-05',
      filters: NO_FILTERS,
    }
    const { rerender } = render(<RenewalsQueueClient {...props} pending={[row as never]} />)
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Synthetic Guard NBI Clearance' })[0])
    expect(screen.getByRole('status').textContent).toContain('1 selected')
    // The server sends a different page (the first row is gone); the old tick must not follow it.
    rerender(<RenewalsQueueClient {...props} pending={[{ ...row, id: 's2', guardName: 'Other Guard' } as never]} />)
    expect(screen.queryByRole('button', { name: 'Approve selected' })).toBeNull()
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Other Guard NBI Clearance' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected' }))
    expect(h.bulk).toHaveBeenCalledWith({ submissionIds: ['s2'], expectedRevs: [{ id: 's2', rev: 1 }] })
  })

  // Catches: dropping the `if (push)` guard in changePerPage, which would send a shared ?ppage= / ?rpage= link to page one for anyone with a remembered size.
  it('restoring a remembered page size writes the sizes but keeps the page of a shared link', () => {
    localStorage.setItem('ef.renewalsPending.perPage', '25')
    localStorage.setItem('ef.renewalsHistory.perPage', '50')
    try {
      mount() // no pperpage / rperpage in the URL: both pagers restore their remembered size
      expect(h.write).toHaveBeenCalledTimes(2)
      for (const [mutate, opts] of h.write.mock.calls) {
        const sp = new URLSearchParams('tab=renewals&ppage=4&rpage=2')
        mutate(sp)
        expect(opts).toMatchObject({ push: false })
        expect(sp.get('ppage')).toBe('4')
        expect(sp.get('rpage')).toBe('2')
      }
      const written = h.write.mock.calls.map(([mutate]) => { const sp = new URLSearchParams(); mutate(sp); return [sp.get('pperpage'), sp.get('rperpage')] })
      expect(written).toEqual(expect.arrayContaining([['25', null], [null, '50']]))
    } finally { localStorage.clear() }
  })
})

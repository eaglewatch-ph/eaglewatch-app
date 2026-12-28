import { renderToStaticMarkup } from 'react-dom/server'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

// The failures caught: (1) a failed read of the record rendered it as empty or short with no warning;
// (2) paging on full_name alone repeats or drops people who share a name across pages (h17); (3) a failed allowance / assignment / status-audit
// read rendered every row with blank Allowance / Position / Date out cells, which reads as "none received"; (4) the permanent-out trigger
// deletes a person's assignments and employees.detachment_id is null, so Last Detachment / Position / Allowance all rendered blank although the
// allowance record, employees.position and the closed employment episode still hold them; (5) search or the status filter drops a person
// who matches by an old guard code or a post name, or lets everyone through; (6) people with no date out crowd the top of "newest first";
// (7) someone with no status row shows no date although employment history has one, or shows an old stint's end while a later one is open;
// (8) a post they held besides the last one is not listed (its assignment row is deleted on the way out), or shows another post's rate;
// (9) the CSV export reads the record for someone without HR access, or stops at the tab's first 50 people;
// (10) Excel shows the export's ₱ as garbage and treats its allowance columns as text, so they cannot be added up;
// (11) a later or unrelated allowance record replaces the post saved when they left, or a lower-rank post is shown as the last one;
// (12) an earlier exit's saved post is read as this one's after they returned and left again, with or without a post on record;
// (13) a saved post whose store was since deleted (a merge) loses its name, or borrows another store's rate;
// (14) a failed read of the saved posts renders the older guesswork as if it were the record.
const orderCalls: { table: string; col: string; ascending?: boolean; nullsFirst?: boolean }[] = []
const state = {
  employeesError: null as unknown, allowanceError: null as unknown, episodesError: null as unknown, snapshotError: null as unknown,
  emp: {} as Record<string, unknown>, emps: null as Record<string, unknown>[] | null,
  allowance: [] as unknown[], episodes: [] as unknown[], audit: [] as unknown[], snapshots: [] as unknown[],
}
const EMP = { id: 'e1', full_name: 'Synthetic Person', guard_code: 'G-1', status: 'resigned', detachment_id: null, detachments: null, position: null }
const tablesRead: string[] = []
const exportGate = vi.fn(async (_section: string): Promise<Response | null> => null)
const builder = (table: string) => {
  tablesRead.push(table)
  let window: [number, number] | null = null
  let ids: string[] | null = null
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'not']) b[m] = () => b
  b.in = (col: string, values: string[]) => { if (col === 'employee_id') ids = values; return b }
  b.range = (from: number, to: number) => { window = [from, to]; return b }
  // Related rows belong to the requested people only, so a chunked read does not see the same fixture row once per chunk.
  const forIds = (rows: unknown[]) => rows.filter((r) => !ids || ids.includes((r as { employee_id: string }).employee_id))
  b.order = (col: string, opts?: { ascending?: boolean; nullsFirst?: boolean }) => {
    orderCalls.push({ table, col, ascending: opts?.ascending, nullsFirst: opts?.nullsFirst })
    return b
  }
  const result = (): { data: unknown[] | null; error: unknown } => {
    if (table === 'employees') {
      if (state.employeesError) return { data: null, error: state.employeesError }
      return { data: state.emps ?? [{ ...EMP, ...state.emp }], error: null }
    }
    if (table === 'detachment_supervisor_allowance') {
      if (state.allowanceError) return { data: null, error: state.allowanceError }
      return { data: forIds(state.allowance), error: null }
    }
    if (table === 'employee_employment_episodes') {
      if (state.episodesError) return { data: null, error: state.episodesError }
      return { data: forIds(state.episodes), error: null }
    }
    if (table === 'employees_status_audit') return { data: forIds(state.audit), error: null }
    if (table === 'supervisor_exit_snapshots') {
      if (state.snapshotError) return { data: null, error: state.snapshotError }
      return { data: forIds(state.snapshots), error: null }
    }
    return { data: [], error: null }
  }
  b.then = (resolve: (r: unknown) => unknown) => {
    const r = result()
    return resolve(r.data && window ? { ...r, data: r.data.slice(window[0], window[1] + 1) } : r)
  }
  return b
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => builder(t) }) }))
vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess: (section: string) => exportGate(section) }))
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
const nav = vi.hoisted(() => ({ query: '', replace: vi.fn() }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
  usePathname: () => '/supervisors', // not jsdom's own "/": the URL writer would read window.location instead
  useRouter: () => ({ push: () => {}, replace: nav.replace }),
  unstable_rethrow: () => {},
}))
vi.mock('@/components/status/EmployeeStatusPill', () => ({ default: () => null }))

import PermanentOutTab from '../PermanentOutTab'
import { GET } from '../export-permanent-out/route'

const exportCsv = (query = '') => GET({ nextUrl: new URL(`http://localhost/export-permanent-out${query}`) } as never)

/** The desktop table alone: the phone cards repeat every row. */
const tableOf = (html: string) => html.match(/<table[\s\S]*<\/table>/)?.[0] ?? ''

beforeEach(() => {
  nav.query = ''
  nav.replace.mockClear()
  __resetUrlParamsOptimistic()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  orderCalls.length = 0
  state.employeesError = null
  state.emps = null
  state.allowanceError = null
  state.episodesError = null
  state.snapshotError = null
  state.snapshots = []
  state.emp = {}
  state.allowance = []
  state.episodes = []
  state.audit = []
  tablesRead.length = 0
  exportGate.mockClear()
})

describe('PermanentOutTab', () => {
  it('a failed read of the record shows the load-failed panel, not an empty record', async () => {
    state.employeesError = { code: '57014' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
  })

  it('a failed allowance read shows the load-failed panel, not blank Allowance cells', async () => {
    state.allowanceError = { code: '57014', message: 'timeout' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Synthetic Person')
  })

  it('people sharing a name neither repeat nor vanish across pages', async () => {
    // 60 people with one name, handed over in reverse id order: only the id tiebreak makes the two pages a partition
    state.emps = Array.from({ length: 60 }, (_, i) => ({ ...EMP, id: `e${i}`, full_name: 'Same Name', guard_code: `G-${String(i).padStart(3, '0')}` })).reverse()
    nav.query = 'view=permanent_out&q=same'
    const markup = async (page: number) => renderToStaticMarkup(await PermanentOutTab({ page, q: 'same' }))
    const codes = async (page: number) => tableOf(await markup(page)).match(/G-\d{3}/g) ?? []
    // page links that drop the search would jump back to the unfiltered record
    expect(await markup(1)).toContain('href="/supervisors?view=permanent_out&amp;q=same&amp;page=2"')
    const first = await codes(1)
    state.emps = [...state.emps].reverse()
    const second = await codes(2)
    expect(first).toHaveLength(50)
    expect(second).toHaveLength(10)
    expect(new Set([...first, ...second]).size).toBe(60)
  })

  it('search matches an old guard code or a post name, the status filter narrows, and an unknown status is ignored', async () => {
    state.emps = [
      { ...EMP, id: 'e1', full_name: 'Ana Sample', previous_guard_codes: ['OLD-77'] },
      { ...EMP, id: 'e2', full_name: 'Ben Sample', status: 'dismissed' },
    ]
    state.allowance = [{ employee_id: 'e2', detachment_id: 'd-1', client_subsidized: null, agency_subsidized: null, detachments: { name: 'North Gate Post' } }]
    const names = async (filters: { q?: string; status?: string }) =>
      tableOf(renderToStaticMarkup(await PermanentOutTab({ page: 1, ...filters }))).match(/(Ana|Ben) Sample/g) ?? []
    expect(await names({ q: 'old-77' })).toEqual(['Ana Sample'])
    expect(await names({ q: 'north gate' })).toEqual(['Ben Sample'])
    expect(await names({ status: 'dismissed' })).toEqual(['Ben Sample'])
    expect(await names({ status: 'on_duty' })).toEqual(['Ana Sample', 'Ben Sample'])
    expect(renderToStaticMarkup(await PermanentOutTab({ page: 1, q: 'nobody' }))).toContain('match these filters')
  })

  // Caught: Clear filters dropped the tab from the URL (the page fell back to the roster) or left the filter on.
  it('a filter that matches nobody offers Clear filters, which keeps the tab', async () => {
    nav.query = 'view=permanent_out&q=nobody&status=dismissed&sort=name&page=2'
    render(await PermanentOutTab({ page: 2, q: 'nobody', status: 'dismissed', sort: 'name' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0])
    expect(nav.replace.mock.lastCall![0]).toBe('/supervisors?view=permanent_out')
  })

  it('lists the newest date out first and people with no date last', async () => {
    state.emps = [
      { ...EMP, id: 'e1', full_name: 'Abe Undated' },
      { ...EMP, id: 'e2', full_name: 'Bea Earlier' },
      { ...EMP, id: 'e3', full_name: 'Cal Later' },
    ]
    state.audit = [
      { employee_id: 'e2', new_status: 'resigned', changed_at: '2026-01-05T02:00:00Z' },
      { employee_id: 'e3', new_status: 'resigned', changed_at: '2026-06-05T02:00:00Z' },
    ]
    const names = async (sort?: string) =>
      tableOf(renderToStaticMarkup(await PermanentOutTab({ page: 1, sort }))).match(/Abe Undated|Bea Earlier|Cal Later/g)
    expect(await names()).toEqual(['Cal Later', 'Bea Earlier', 'Abe Undated'])
    expect(await names('name')).toEqual(['Abe Undated', 'Bea Earlier', 'Cal Later'])
  })

  it('with no status row, takes the date out from employment history, unless an episode is still open', async () => {
    const closed = { employee_id: 'e1', detachment_id: null, end_date: '2026-03-01', start_date: '2025-01-01', created_at: '2025-01-01T00:00:00Z', exit_reason: 'resigned', source: 'movement' }
    state.episodes = [closed]
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('dateTime="2026-03-01"')
    expect(html).toContain('from employment history')
    state.episodes = [closed, { ...closed, end_date: null, start_date: '2026-04-01', exit_reason: null }]
    const open = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(open).not.toContain('2026-03-01')
    expect(open).not.toContain('from employment history')
  })

  it('lists the other posts from allowance records with their own latest rate, and not the one shown as last', async () => {
    const row = (detachment_id: string, name: string, client: string | null, agency: string | null) =>
      ({ employee_id: 'e1', detachment_id, client_subsidized: client, agency_subsidized: agency, detachments: { name } })
    state.allowance = [
      row('d-a', 'Alpha Post', '900', null),
      row('d-a', 'Alpha Post', '1100', '300'),
      row('d-b', 'Bravo Post', null, null),
      row('d-c', 'Charlie Post', '2500', null),
    ]
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    const list = html.slice(html.indexOf('<details'), html.indexOf('</details>'))
    expect(list).toContain('+2 more')
    expect(list).toMatch(/Alpha Post<\/span>: ₱1,100 client \/ ₱300 agency/)
    expect(list).toMatch(/Bravo Post<\/span>: no rate saved/)
    expect(list).not.toContain('Charlie Post')
    state.allowance = [row('d-c', 'Charlie Post', '2500', null)]
    expect(renderToStaticMarkup(await PermanentOutTab({ page: 1 }))).not.toContain('<details')
  })

  it('with no assignment and no employees.detachment_id, shows the latest allowance record\'s detachment, employees.position and that amount, ahead of a closed episode', async () => {
    state.emp = { position: 'Supervisor II' }
    // ascending by effective_from, as the query orders them: the last row is the latest record
    state.allowance = [
      { employee_id: 'e1', detachment_id: 'd-old', client_subsidized: '1000', agency_subsidized: null, detachments: { name: 'Older Allowance Post' } },
      { employee_id: 'e1', detachment_id: 'd-new', client_subsidized: '2500', agency_subsidized: null, detachments: { name: 'Latest Allowance Post' } },
    ]
    state.episodes = [
      { employee_id: 'e1', detachment_id: 'd-ep', end_date: '2026-01-01', start_date: '2025-01-01', created_at: '2025-01-01T00:00:00Z', exit_reason: 'resigned', detachments: { name: 'Episode Post' } },
    ]
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    // "last row wins" only holds if the read really is ascending: effective_from, then updated_at (nulls first), then the unique id tiebreak
    expect(orderCalls.filter((o) => o.table === 'detachment_supervisor_allowance').map(({ col, ascending, nullsFirst }) => ({ col, ascending, nullsFirst }))).toEqual([
      { col: 'effective_from', ascending: true, nullsFirst: undefined },
      { col: 'updated_at', ascending: true, nullsFirst: true },
      { col: 'id', ascending: true, nullsFirst: undefined },
    ])
    // the older post is listed under "+N more"; outside that list, only the latest post and amount may show
    const shown = html.replace(/<details.*?<\/details>/g, '')
    expect(shown).toContain('Latest Allowance Post')
    expect(shown).toContain('Supervisor II')
    expect(shown).toContain('2,500')
    expect(shown).not.toContain('Older Allowance Post')
    expect(html).not.toContain('Episode Post')
    expect(shown).not.toContain('1,000')
  })

  it('with no assignment and no allowance record, falls back to the last closed episode\'s detachment', async () => {
    state.episodes = [
      { employee_id: 'e1', detachment_id: 'd-ep', end_date: '2026-01-01', start_date: '2025-01-01', created_at: '2025-01-01T00:00:00Z', exit_reason: 'resigned', detachments: { name: 'Episode Post' } },
    ]
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('Episode Post')
  })

  it('a failed employment-episodes read shows the load-failed panel, not a blank Last Detachment', async () => {
    state.episodesError = { code: '57014', message: 'timeout' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Synthetic Person')
  })

  const savedPost = (id: string, exited_at: string, detachment_id: string | null, detachment_name: string | null, position: string | null, client: string | null = null) =>
    ({ id, employee_id: 'e1', exited_at, detachment_id, detachment_name, position, client_subsidized: client, agency_subsidized: null })
  const allowanceAt = (detachment_id: string, name: string, client: string) =>
    ({ employee_id: 'e1', detachment_id, client_subsidized: client, agency_subsidized: null, detachments: { name } })
  const EXIT = '2026-06-01T02:00:00+00:00'
  /** The page, and the same without the "+N more" list: what the row itself shows. */
  const renderRow = async () => {
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    return { html, shown: html.replace(/<details.*?<\/details>/g, ''), list: html.match(/<details.*?<\/details>/)?.[0] ?? '' }
  }

  it('the post saved at the exit wins over later allowance records, highest rank first, each with its own saved rate', async () => {
    state.emp = { position: 'CCTV' }
    state.snapshots = [
      savedPost('s1', EXIT, 'd-second', 'Second Post', 'CCTV', '700'),
      savedPost('s2', EXIT, 'd-exit', 'Exit Post', 'Detachment Commander', '1500'),
    ]
    state.allowance = [allowanceAt('d-exit', 'Exit Post', '1800'), allowanceAt('d-second', 'Second Post', '800'), allowanceAt('d-later', 'Later Post', '9000')]
    const { shown, list } = await renderRow()
    expect(shown).toContain('Exit Post')
    expect(shown).toContain('Detachment Commander')
    expect(shown).toContain('₱1,500')
    expect(shown).not.toMatch(/1,800|9,000|Later Post|Second Post/)
    expect(list).toContain('+2 more')
    expect(list).toMatch(/Second Post<\/span>: ₱700 client/)
    expect(list).toMatch(/Later Post<\/span>: ₱9,000 client/)
    expect(list).not.toContain('Exit Post')
  })

  it('only the newest exit counts, and a newest exit with no post falls back to the records', async () => {
    const earlier = savedPost('s1', '2025-02-01T02:00:00+00:00', 'd-first', 'First Exit Post', 'Detachment Commander', '1000')
    const newest = savedPost('s2', EXIT, 'd-second', 'Second Exit Post', 'Supervisor', '1200')
    state.snapshots = [earlier, newest]
    const rehired = (await renderRow()).html
    expect(rehired).toContain('Second Exit Post')
    expect(rehired).not.toContain('First Exit Post')
    state.snapshots = [earlier, newest, savedPost('s3', '2026-09-01T02:00:00+00:00', null, null, null)]
    state.allowance = [allowanceAt('d-allow', 'Allowance Post', '2500')]
    const bare = (await renderRow()).html
    expect(bare).toContain('Allowance Post')
    expect(bare).toContain('₱2,500')
    expect(bare).not.toContain('Exit Post')
  })

  it('a saved post whose store was deleted still shows its name, unlinked, and borrows no rate', async () => {
    state.emp = { position: 'Supervisor II' }
    state.snapshots = [savedPost('s1', EXIT, null, 'Merged Away Post', null)]
    state.allowance = [allowanceAt('d-kept', 'Kept Post', '2000')]
    const { shown, list } = await renderRow()
    expect(shown).toContain('Merged Away Post')
    expect(shown).toContain('Supervisor II')
    expect(shown).not.toMatch(/Kept Post|2,000|clients\/detachments/)
    expect(list).toMatch(/Kept Post<\/span>: ₱2,000 client/)
  })

  it('a failed saved-post read shows the load-failed panel, not the older records', async () => {
    state.snapshotError = { code: '57014', message: 'timeout' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Synthetic Person')
  })

  it('the export, refused without HR access, loads no data', async () => {
    exportGate.mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))
    const res = await exportCsv()
    expect(res.status).toBe(403)
    expect(exportGate).toHaveBeenCalledWith('human-resources')
    expect(tablesRead).toEqual([])
  })

  it('the export returns every matching person past the first page', async () => {
    state.emps = Array.from({ length: 60 }, (_, i) => ({ ...EMP, id: `e${i}`, full_name: i < 55 ? `Match ${i}` : `Other ${i}` }))
    const lines = (await (await exportCsv('?view=permanent_out&page=2&q=match')).text()).split('\r\n')
    expect(lines).toHaveLength(56)
    expect(lines.slice(1).every((l) => l.startsWith('Match '))).toBe(true)
  })

  it('the export opens in Excel with a readable ₱ and allowances it can add up', async () => {
    state.allowance = [
      { employee_id: 'e1', detachment_id: 'd-old', client_subsidized: '900', agency_subsidized: null, detachments: { name: 'Older Post' } },
      { employee_id: 'e1', detachment_id: 'd-new', client_subsidized: '2,500', agency_subsidized: 'per memo', detachments: { name: 'Latest Post' } },
    ]
    const bytes = new Uint8Array(await (await exportCsv()).arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]) // text() drops the marker, so check the bytes
    expect(new TextDecoder().decode(bytes)).toContain(',Latest Post,,2500,per memo,Older Post: ₱900 client,')
  })
})

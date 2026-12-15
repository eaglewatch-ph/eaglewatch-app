import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import RankedSection from './RankedSection'
import { SA_GROUPING_STORAGE_KEY, useSaGroupingPref, type SaGroupingChange } from './SaGroupSwitch'
import type { RankedDetachmentRow } from './queries'
import type { SaGroupMap } from '@/lib/doc201/sa-grouping'

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/expiring-files',
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('../ChasePackButton', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

const row = (n: number, name: string, expiredDocs: number): RankedDetachmentRow => ({
  detachmentId: ID(n), detachmentName: name, expiredDocs, guardsAffected: expiredDocs /* one doc per guard: the default guards sort keeps the size order */, worstDaysOverdue: 1, perType: { nbi_clearance: expiredDocs },
})
const table = () => within(screen.getByRole('table'))
const bodyNames = () => table().getAllByRole('row').slice(2, -1).map((r) => (within(r).queryAllByRole('cell')[2]?.textContent ?? '').trim())

beforeEach(() => { localStorage.clear(); nav.search = ''; window.history.replaceState(null, '', '/') })
// hydrateRoot trees are not RTL's: unmount them, or their subscriptions keep the store's in-memory choice alive into the next test
const roots: Array<{ unmount: () => void }> = []
afterEach(() => { roots.splice(0).forEach((r) => r.unmount()); document.body.innerHTML = '' })

// One flat site (200 docs) and sixteen stores of ONE SA group (16 .. 1 docs, row order = size order). Grouped: two top-level rows = one page.
// Flat: seventeen rows = two pages, and the last store sits on page 2.
const STORE_ROWS = [row(1, 'Big Site', 200), ...Array.from({ length: 16 }, (_, i) => row(i + 2, `Store ${i + 1}`, 16 - i))]
const STORE_GROUPS: SaGroupMap = Object.fromEntries(
  Array.from({ length: 16 }, (_, i) => [ID(i + 2), { key: 'sa:mcd:xena', label: 'McDonalds · Xena' }]),
)
const element = (props: Partial<React.ComponentProps<typeof RankedSection>> = {}) => (
  <RankedSection rows={STORE_ROWS} saGroups={STORE_GROUPS} selectedId={ID(17)} onSelect={() => {}} typeIdByKey={{}} {...props} />
)

/** Server-render, then hydrate with a remembered OFF choice: the choice arrives AFTER the first (grouped) render, like a real page load. */
async function hydrateWithRemembered(off: boolean, props: Partial<React.ComponentProps<typeof RankedSection>> = {}) {
  const html = renderToString(element(props))
  const container = document.createElement('div')
  container.innerHTML = html
  document.body.appendChild(container)
  if (off) localStorage.setItem(SA_GROUPING_STORAGE_KEY, '0')
  await act(async () => { roots.push(hydrateRoot(container, element(props))) })
}

describe('the remembered "Group single post stores by SA" OFF x a ?sel= landing page', () => {
  it('restoring OFF re-resolves the selected store\'s page for the flat list', async () => {
    await hydrateWithRemembered(true)
    expect(bodyNames()).toContain('Store 16')
    expect(bodyNames()).not.toContain('Big Site')
  })

  it('stays on the grouped landing page when nothing was remembered', async () => {
    await hydrateWithRemembered(false)
    expect(bodyNames().slice(0, 2)).toEqual(['Big Site', 'McDonalds · Xena16 stores']) // the selected store's group is open under it
  })

  it('an explicit ?dpage= wins over the restore', async () => {
    nav.search = 'dpage=1'
    await hydrateWithRemembered(true)
    expect(bodyNames()).toContain('Big Site')
    expect(bodyNames()).not.toContain('Store 16')
  })
})

describe('both per-detachment tables share one grouping preference', () => {
  function Probe({ name, log }: { name: string; log: string[] }) {
    const [on, set] = useSaGroupingPref((kind: SaGroupingChange, now) => log.push(`${name}:${kind}:${now}`))
    return <button type="button" onClick={() => set(!on)}>{`${name} ${on ? 'on' : 'off'}`}</button>
  }

  it('a flip in one instance moves the other at once; only the follower is told', async () => {
    const log: string[] = []
    render(<><Probe name="a" log={log} /><Probe name="b" log={log} /></>)
    expect(screen.getByRole('button', { name: 'b on' })).toBeInTheDocument()
    await act(async () => { screen.getByRole('button', { name: 'a on' }).click() })
    expect(screen.getByRole('button', { name: 'a off' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'b off' })).toBeInTheDocument()
    expect(localStorage.getItem(SA_GROUPING_STORAGE_KEY)).toBe('0')
    expect(log).toEqual(['b:followed:false'])
  })

  it('a table that follows the other\'s flip starts again at page 1', async () => {
    // Sixteen flat sites + a two-store group: 17 top-level rows grouped (2 pages), 18 flat (2 pages). Start flat, on page 2.
    const rows = [...Array.from({ length: 16 }, (_, i) => row(i + 1, `Flat ${i + 1}`, 60 - i)), row(20, 'Mcd One', 3), row(21, 'Mcd Two', 2)]
    const groups: SaGroupMap = { [ID(20)]: { key: 'sa:mcd:xena', label: 'McDonalds · Xena' }, [ID(21)]: { key: 'sa:mcd:xena', label: 'McDonalds · Xena' } }
    localStorage.setItem(SA_GROUPING_STORAGE_KEY, '0')
    nav.search = 'dpage=2'
    const log: string[] = []
    render(<>{element({ rows, saGroups: groups, selectedId: null })}<Probe name="other" log={log} /></>)
    expect(bodyNames()).toEqual(['Flat 16', 'Mcd One', 'Mcd Two'])
    await act(async () => { screen.getByRole('button', { name: 'other off' }).click() })
    expect(bodyNames()[0]).toBe('Flat 1')
  })

  it('a table with no SA groups keeps its page when the other one is flipped (nothing changes on it)', async () => {
    const rows = Array.from({ length: 18 }, (_, i) => row(i + 1, `Flat ${i + 1}`, 60 - i))
    nav.search = 'dpage=2'
    const log: string[] = []
    render(<>{element({ rows, saGroups: {}, selectedId: null })}<Probe name="other" log={log} /></>)
    expect(bodyNames()).toEqual(['Flat 16', 'Flat 17', 'Flat 18'])
    await act(async () => { screen.getByRole('button', { name: 'other on' }).click() })
    expect(bodyNames()).toEqual(['Flat 16', 'Flat 17', 'Flat 18'])
  })
})

describe('the shared grouping preference when localStorage refuses the write', () => {
  let handle: { set: (on: boolean) => void } | null = null
  function Probe({ name, log }: { name: string; log: string[] }) {
    const [on, set] = useSaGroupingPref((kind: SaGroupingChange, now) => log.push(`${name}:${kind}:${now}`))
    if (name === 'a') handle = { set }
    return <button type="button" onClick={() => set(!on)}>{`${name} ${on ? 'on' : 'off'}`}</button>
  }
  const refuseWrites = () => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError') })
  afterEach(() => { cleanup(); vi.restoreAllMocks(); handle = null }) // unmount: the last table leaving forgets the in-memory choice

  it('a remembered ON still flips OFF when the write is refused (the in-memory choice wins)', async () => {
    localStorage.setItem(SA_GROUPING_STORAGE_KEY, '1')
    refuseWrites()
    render(<Probe name="a" log={[]} />)
    expect(screen.getByRole('button', { name: 'a on' })).toBeInTheDocument()
    await act(async () => { screen.getByRole('button', { name: 'a on' }).click() })
    expect(screen.getByRole('button', { name: 'a off' })).toBeInTheDocument()
    await act(async () => { screen.getByRole('button', { name: 'a off' }).click() })
    expect(screen.getByRole('button', { name: 'a on' })).toBeInTheDocument()
  })

  it('a set() that leaves the value where it was does not swallow the next followed flip', async () => {
    const log: string[] = []
    render(<><Probe name="a" log={log} /><Probe name="b" log={log} /></>)
    await act(async () => { handle?.set(false); handle?.set(true) }) // batched: no net change for a
    expect(log).toEqual([])
    await act(async () => { screen.getByRole('button', { name: 'b on' }).click() })
    expect(log).toEqual(['a:followed:false'])
  })

  it('another tab\'s later write is not shadowed by a choice kept in memory', async () => {
    const setItem = refuseWrites()
    render(<Probe name="a" log={[]} />)
    await act(async () => { screen.getByRole('button', { name: 'a on' }).click() })
    expect(screen.getByRole('button', { name: 'a off' })).toBeInTheDocument()
    setItem.mockRestore() // this tab can write again; "the other tab" stores ON and the storage event arrives
    localStorage.setItem(SA_GROUPING_STORAGE_KEY, '1')
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: SA_GROUPING_STORAGE_KEY })) })
    expect(screen.getByRole('button', { name: 'a on' })).toBeInTheDocument()
  })
})

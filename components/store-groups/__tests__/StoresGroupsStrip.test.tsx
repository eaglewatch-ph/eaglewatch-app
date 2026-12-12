import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import GroupsStrip from '../GroupsStrip'
import { buildSnapshot } from '@/lib/store-groups/snapshot'
import { groupForManpower, summarizeGroups, groupAnchorOwners, groupAnchorId } from '@/lib/store-groups/grouping'

// Task 16B. The Master Lists › Stores page is an async server component (Supabase + auth), so it has no
// render harness; this wires the same pieces the page wires (groupForManpower -> summarizeGroups ->
// GroupsStrip, groupAnchorOwners/groupAnchorId on the headers) with NO ManpowerCollapseProvider and checks
// that every chip href lands on a header id.
const row = (id: string, g: number | null, sa: string, status = 'operational') =>
  ({ id, store_group: g, status, sa_key: sa, sa_name_raw: null })
const snap = buildSnapshot({
  branches: [
    row('a1', 1, 'e1'), row('a2', 2, 'e1'), row('a3', null, 'e1'),
    // deploy window: number 3 is held by two SAs; only the first SA's header may carry the id
    row('b1', 3, 'e2'), row('c1', 3, 'e3'),
  ],
  names: [{ store_group: 1, name: 'Iloilo' }],
})
const branches = ['a1', 'a2', 'a3', 'b1', 'c1'].map((id) => ({ id, name: id }))
const saList = groupForManpower(branches, snap, new Map([['e1', 'Ana'], ['e2', 'Ben'], ['e3', 'Cy']]), 'Unassigned')
const vacant = new Set(['a2'])
const summary = summarizeGroups(saList, (first) => vacant.has(first.id))
const owners = groupAnchorOwners(saList)

// Mirrors the page: a header element per drawn group bucket, id from groupAnchorId, same suffix as the strip.
function Headers({ suffix }: { suffix: '' | '-m' }) {
  return (
    <>
      {saList.flatMap((sa) => sa.buckets.map((bk) => bk.kind === 'ungrouped' ? null : (
        <div key={`${sa.saKey}-${bk.ref.storeGroup}`} id={groupAnchorId(owners, sa.saKey, bk.ref.storeGroup, suffix)} className="scroll-mt-24">
          {sa.saLabel} / {bk.ref.storeGroup}
        </div>
      )))}
    </>
  )
}

const scrolled: string[] = []
beforeEach(() => {
  scrolled.length = 0
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this.id) })
})

describe('Stores page Groups strip wiring (no collapse provider)', () => {
  it.each(['', '-m'] as const)('renders the counts and one chip per group; every href%s has exactly one header with that id', (suffix) => {
    render(<><GroupsStrip summary={summary} anchorSuffix={suffix} /><Headers suffix={suffix} /></>)
    const nav = screen.getByRole('navigation', { name: 'Groups' })
    expect(nav.textContent).toContain('3 groups · 2 unnamed')
    expect(nav.textContent).toContain('vacant reliever')
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(3)   // 1, 2, 3 - the shared number 3 is ONE chip
    for (const a of links) {
      const id = a.getAttribute('href')!.slice(1)
      expect(id).toMatch(new RegExp(`^group-\\d+${suffix}$`))
      expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1)
    }
  })
  it('clicking a chip scrolls its header into view without a provider', () => {
    render(<><GroupsStrip summary={summary} anchorSuffix="" /><Headers suffix="" /></>)
    fireEvent.click(screen.getByRole('link', { name: /Group 2/ }))
    expect(scrolled).toEqual(['group-2'])
  })
})

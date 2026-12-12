import { describe, expect, it, vi } from 'vitest'
import { makeFranchiseFake } from './franchise-fake'

vi.mock('server-only', () => ({}))

import { countFranchise, loadFranchiseAll, loadFranchisePage, parseFranchiseFilter, searchParamsRecord } from '../franchise-load'
import { buildFranchiseCsv } from '../franchise-csv'

// The franchise list loader against an in-memory Supabase fake. Synthetic data only (made-up posts, guards and narratives).

const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'
const POSTS = [{ id: P1, name: 'Post Alpha' }, { id: P2, name: 'Post Bravo' }]

type Spec = { id: string; post: string | null; storePost?: string | null; storeId?: string | null; incidentDate: string; incidentDay: string; state?: string }

const uir = (s: Spec) => ({
  id: s.id,
  uir_ref: `UIR-${s.id}`,
  incident_date: s.incidentDate,
  incident_type: 'Theft',
  risk_category: 'blue',
  detachment_id: s.post,
  store_id: s.storeId ?? null,
  stores: s.storeId ? { name: `Store ${s.storeId}`, detachment_id: s.storePost ?? null } : null,
  guards: { full_name: `Guard ${s.id}` },
  uir_mcdo_sends: { state: s.state ?? 'skipped_franchise', incident_day: s.incidentDay },
  who_text: `who ${s.id}`,
  what_text: `what ${s.id} at ${s.post === P1 ? 'Alpha' : 'Bravo'}`,
  when_text: `when ${s.id}`,
  where_text: `where ${s.id}`,
  why_text: `why ${s.id}`,
  how_text: `how ${s.id}`,
  actions_taken: `actions ${s.id}`,
})

/** 130 franchise rows: even index -> P1, odd -> P2; the first 70 in November, the rest in October; plus one sent row that must never list. */
function fixture() {
  const specs: Spec[] = Array.from({ length: 130 }, (_, i) => {
    const nov = i < 70
    const day = String((i % 27) + 1).padStart(2, '0')
    return {
      id: `u${String(i).padStart(3, '0')}`,
      post: i % 2 === 0 ? P1 : P2,
      incidentDate: `${nov ? '2026-11' : '2026-10'}-${day}T02:00:00Z`,
      incidentDay: `${nov ? '2026-11' : '2026-10'}-${day}`,
    }
  })
  const sent: Spec = { id: 'u-sent', post: P1, incidentDate: '2026-11-05T02:00:00Z', incidentDay: '2026-11-05', state: 'sent' }
  return { specs, tables: { guard_uirs: [...specs, sent].map(uir), detachments: POSTS, uir_mcdo_sends: [...specs, sent].map((s) => ({ uir_id: s.id, state: s.state ?? 'skipped_franchise' })) } }
}

describe('parseFranchiseFilter', () => {
  it('reads absent filters as null and valid ones as given', () => {
    expect(parseFranchiseFilter({})).toEqual({ ok: true, filter: { post: null, month: null } })
    expect(parseFranchiseFilter({ post: P1, month: '2026-11', page: '3' })).toEqual({ ok: true, filter: { post: P1, month: '2026-11' } })
    // Postgres returns lowercase ids and the loader compares with ===, so a valid uppercase id must still reach its rows
    const upper = 'ABCDEF12-ABCD-4ABC-8ABC-ABCDEF123456'
    expect(parseFranchiseFilter({ post: upper })).toEqual({ ok: true, filter: { post: upper.toLowerCase(), month: null } })
  })

  it('rejects a malformed post or month, never reads it as no filter (a bad post must not widen to every franchise)', () => {
    for (const sp of [{ post: 'nope' }, { post: '' }, { month: '2026-13' }, { month: '2026-1' }, { month: '' }, { post: P1, month: 'x' }, { post: [P1, P2] }, { month: ['2026-11', '2026-10'] }]) {
      expect(parseFranchiseFilter(sp)).toEqual({ ok: false })
    }
  })

  it('a repeated post param is rejected by the route record and the page record alike', () => {
    const fromRoute = searchParamsRecord(new URLSearchParams(`post=${P1}&post=${P2}`))
    expect(fromRoute.post).toEqual([P1, P2])
    expect(parseFranchiseFilter(fromRoute)).toEqual({ ok: false })
    // the page hands Next's record, which already holds an array for a repeated key
    expect(parseFranchiseFilter({ post: [P1, P2] })).toEqual({ ok: false })
    // one value stays a string
    expect(searchParamsRecord(new URLSearchParams(`post=${P1}&month=2026-11`))).toEqual({ post: P1, month: '2026-11' })
  })
})

describe('franchise list loader', () => {
  it('export returns exactly the selected post+month rows across page boundaries and none of the other post\'s text', async () => {
    const { specs, tables } = fixture()
    const fake = makeFranchiseFake(tables)
    const rows = await loadFranchiseAll(fake.client, { post: P1, month: '2026-11' }, { pageSize: 50 })
    const expected = specs.filter((s) => s.post === P1 && s.incidentDay.startsWith('2026-11')).map((s) => s.id).sort()
    expect(rows.map((r) => r.id).sort()).toEqual(expected)
    expect(expected.length).toBeGreaterThan(0)
    expect(JSON.stringify(rows)).not.toContain('Bravo')
    // unfiltered: all 130 franchise rows exactly once (the 'sent' row never), crossing the 50-row boundary twice
    const all = await loadFranchiseAll(fake.client, { post: null, month: null }, { pageSize: 50 })
    expect(new Set(all.map((r) => r.id)).size).toBe(130)
    expect(all.some((r) => r.id === 'u-sent')).toBe(false)
  })

  it('export drops a report that moved post or left skipped_franchise between the reads, and builds a kept row from the narrative read alone (never new text under the old post or old risk)', async () => {
    const { tables } = fixture()
    const fake = makeFranchiseFake(tables)
    const byId = (id: string) => tables.guard_uirs.find((r: { id: string }) => r.id === id) as any
    // the narrative read is the one that selects the text columns: right before it runs, u000 is corrected to P2 and u002 is sent
    const client = {
      from: (t: string) => ({
        select: (cols?: string, o?: { head?: boolean; count?: string }) => {
          if (t === 'guard_uirs' && cols?.includes('who_text')) {
            byId('u000').detachment_id = P2
            byId('u000').what_text = 'REVISED under Bravo'
            byId('u002').uir_mcdo_sends.state = 'sent'
            // u004 keeps its post and month but its risk and narrative are corrected together
            byId('u004').risk_category = 'red'
            byId('u004').what_text = 'REVISED same post'
          }
          return fake.client.from(t).select(cols, o)
        },
      }),
    }
    const rows = await loadFranchiseAll(client, { post: P1, month: null }, { pageSize: 50 })
    const ids = rows.map((r) => r.id)
    expect(ids).not.toContain('u000')
    expect(ids).not.toContain('u002')
    expect(ids).toContain('u004')
    expect(JSON.stringify(rows)).not.toContain('REVISED under Bravo')
    // every field of an exported row comes from the one narrative read: the new risk travels with the new narrative, never the old risk with it
    expect(rows.find((r) => r.id === 'u004')).toMatchObject({ risk: 'red', what: 'REVISED same post' })
  })

  it('lists a page in incident-date-desc, id-asc order with the total and the post options of the whole visible set', async () => {
    const { tables } = fixture()
    const fake = makeFranchiseFake(tables)
    const p2 = await loadFranchisePage(fake.client, { post: null, month: null }, 2)
    expect(p2).toMatchObject({ total: 130, page: 2, pageSize: 50 })
    expect(p2.rows).toHaveLength(50)
    const dates = p2.rows.map((r) => Date.parse(r.incidentDate))
    expect([...dates].sort((a, b) => b - a)).toEqual(dates)
    expect(p2.posts).toEqual([{ id: P1, name: 'Post Alpha' }, { id: P2, name: 'Post Bravo' }])
    // a page past the end serves the last page
    expect((await loadFranchisePage(fake.client, { post: null, month: null }, 9)).page).toBe(3)
    // filtered total
    expect((await loadFranchisePage(fake.client, { post: P2, month: '2026-10' }, 1)).total).toBe(30)
  })

  it('a store-derived post (detachment_id null) lists and filters under its effective post', async () => {
    const fake = makeFranchiseFake({
      guard_uirs: [uir({ id: 'u-store', post: null, storeId: 's1', storePost: P1, incidentDate: '2026-11-03T02:00:00Z', incidentDay: '2026-11-03' })],
      detachments: POSTS,
    })
    const page = await loadFranchisePage(fake.client, { post: P1, month: null }, 1)
    expect(page.rows).toMatchObject([{ id: 'u-store', postId: P1, postName: 'Post Alpha' }])
    expect(page.posts.map((p) => p.id)).toEqual([P1])
    expect((await loadFranchisePage(fake.client, { post: P2, month: null }, 1)).rows).toEqual([])
  })

  it('a UIR at 2026-10-31T16:00:00Z with incident_day 2026-11-01 is in November and shows PHT 2026-11-01 00:00', async () => {
    const fake = makeFranchiseFake({
      guard_uirs: [uir({ id: 'u-edge', post: P1, incidentDate: '2026-10-31T16:00:00Z', incidentDay: '2026-11-01' })],
      detachments: POSTS,
    })
    expect((await loadFranchisePage(fake.client, { post: null, month: '2026-11' }, 1)).total).toBe(1)
    expect((await loadFranchisePage(fake.client, { post: null, month: '2026-10' }, 1)).total).toBe(0)
    const csv = buildFranchiseCsv(await loadFranchiseAll(fake.client, { post: null, month: '2026-11' }))
    expect(csv).toContain('Nov 1, 2026')
    expect(csv).toContain('12:00 AM')
    expect(csv).not.toContain('Oct 31')
  })

  it('when_text and actions_taken are exported', async () => {
    const { tables } = fixture()
    const fake = makeFranchiseFake(tables)
    const csv = buildFranchiseCsv(await loadFranchiseAll(fake.client, { post: P1, month: '2026-11' }))
    const [header, first] = csv.split('\r\n')
    expect(header).toBe('UIR no.,Incident date,Post,Incident type,Risk,Guard,Who,What,When,Where,Why,How,Actions taken')
    expect(first).toMatch(/when u\d{3},where u\d{3},why u\d{3},how u\d{3},actions u\d{3}$/)
  })

  it('a post with 120 stores filters to exactly its rows', async () => {
    const stores = Array.from({ length: 120 }, (_, i) => `s${String(i).padStart(3, '0')}`)
    const specs: Spec[] = [
      ...stores.map((s, i): Spec => ({ id: `big${String(i).padStart(3, '0')}`, post: null, storeId: s, storePost: P1, incidentDate: '2026-11-02T02:00:00Z', incidentDay: '2026-11-02' })),
      { id: 'other', post: P2, incidentDate: '2026-11-02T02:00:00Z', incidentDay: '2026-11-02' },
    ]
    const fake = makeFranchiseFake({ guard_uirs: specs.map(uir), detachments: POSTS })
    const rows = await loadFranchiseAll(fake.client, { post: P1, month: null }, { pageSize: 50 })
    expect(rows).toHaveLength(120)
    expect(rows.every((r) => r.id.startsWith('big'))).toBe(true)
    // no id list over the URL limit, however many stores the post has (h12)
    expect(Math.max(0, ...fake.inCalls.map((c) => c.size))).toBeLessThan(100)
  })

  it('the unfiltered count is a head count on uir_mcdo_sends only (no light read of every row)', async () => {
    const { tables } = fixture()
    const fake = makeFranchiseFake(tables)
    expect(await countFranchise(fake.client)).toBe(130)
    expect(fake.reads).toEqual(['uir_mcdo_sends'])
  })
})

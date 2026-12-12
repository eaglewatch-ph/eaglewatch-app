// lib/ci-stats/params.test.ts
import { describe, it, expect } from 'vitest'
import { parseCiStatsParams, serializeCiStatsParams, defaultRange, autoGroupBy, previousWindow, toRpcInput, toNowRpcInput, resolveOwnerMe, presetParams, PRESETS, type CiStatsParams } from './params'
import { MCDO_CLIENT_ID, MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
import { DEFAULT_TARGETS } from './types'

const TODAY = '2026-09-04'
const MCDO = '11111111-1111-4111-8111-111111111111'

describe('defaults', () => {
  it('last 90 days, auto group-by by span, incident basis, every stage', () => {
    expect(defaultRange(TODAY)).toEqual({ from: '2026-06-07', to: '2026-09-04' })
    expect(autoGroupBy('2026-08-01', '2026-09-04')).toBe('day')
    expect(autoGroupBy('2026-06-07', '2026-09-04')).toBe('week')
    expect(autoGroupBy('2026-01-01', '2026-09-04')).toBe('month')
    const p = parseCiStatsParams(new URLSearchParams(''), TODAY)
    expect(p.from).toBe('2026-06-07'); expect(p.by).toBe('week'); expect(p.basis).toBe('incident')
    expect(p.stage).toEqual(['open', 'resolved', 'emailed']); expect(p.crit).toEqual([1, 10]); expect(p.client).toBeNull()
  })
  it('previous window is the same length, ending the day before', () => {
    expect(previousWindow('2026-08-01', '2026-08-31')).toEqual({ from: '2026-07-01', to: '2026-07-31' })
  })
})

describe('parse / serialize round trip', () => {
  it('keeps every filter and drops defaults from the URL', () => {
    const sp = new URLSearchParams('from=2026-08-01&to=2026-08-31&by=month&basis=filed&cmp=1&stage=open,resolved&risk=red,blue&crit=7-10&client=all&area=NCR&city=Quezon%20City&region=North&pc=PC%20Henry&det=d1&sa=s1&owner=u1&resolver=u2&type=Managers%20Theft,Robbery&cctv=outstanding&photos=1&video=0&tbl=period,types')
    const p = parseCiStatsParams(sp, TODAY)
    expect(p.stage).toEqual(['open', 'resolved']); expect(p.crit).toEqual([7, 10]); expect(p.client).toBe('all'); expect(p.cctv).toBe('outstanding'); expect(p.photos).toBe(true); expect(p.video).toBe(false)
    expect(serializeCiStatsParams(p, TODAY).toString()).toBe(sp.toString())
    expect(serializeCiStatsParams(parseCiStatsParams(new URLSearchParams(''), TODAY), TODAY).toString()).toBe('')
  })
  it('basis=resolved restricts stage to resolved,emailed; basis=emailed to emailed', () => {
    expect(parseCiStatsParams(new URLSearchParams('basis=resolved'), TODAY).stage).toEqual(['resolved', 'emailed'])
    expect(parseCiStatsParams(new URLSearchParams('basis=emailed&stage=open,emailed'), TODAY).stage).toEqual(['emailed'])
  })
  it('rejects a bad crit range and a reversed date range', () => {
    const p = parseCiStatsParams(new URLSearchParams('crit=9-2&from=2026-09-04&to=2026-08-01'), TODAY)
    expect(p.crit).toEqual([1, 10]); expect(p.from).toBe('2026-06-07')
  })
})

describe('toRpcInput', () => {
  const base: CiStatsParams = parseCiStatsParams(new URLSearchParams(''), TODAY)
  it('resolves the client default to McDonald’s, omits client for all, passes targets', () => {
    expect(toRpcInput(base, { mcdoClientId: MCDO, targets: DEFAULT_TARGETS }).client).toBe(MCDO)
    expect(toRpcInput({ ...base, client: 'all' }, { mcdoClientId: MCDO, targets: DEFAULT_TARGETS })).not.toHaveProperty('client')
    const out = toRpcInput({ ...base, crit: [7, 10], cctv: 'form', photos: false }, { mcdoClientId: MCDO, targets: DEFAULT_TARGETS })
    expect(out.crit_min).toBe(7); expect(out.crit_max).toBe(10); expect(out.cctv).toBe('form'); expect(out.photos).toBe(false)
    expect((out.targets as { resolve_days: number }).resolve_days).toBe(14)
  })
  it('the board input drops period keys and keeps place/people keys', () => {
    const out = toNowRpcInput({ ...base, area: 'NCR', owner: 'u1', cmp: true }, { mcdoClientId: MCDO, targets: DEFAULT_TARGETS })
    expect(out).not.toHaveProperty('from'); expect(out).not.toHaveProperty('stage'); expect(out.area).toBe('NCR'); expect(out.owner).toBe('u1')
  })
})

describe('presets', () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

  it('monthly client report = last calendar month, monthly, compare; open cases = 180 days filed, board view; this month = all clients by day', () => {
    const mcdo = PRESETS.find((p) => p.id === 'mcdo-monthly')!
    expect(mcdo.params(TODAY)).toMatchObject({ from: '2026-08-01', to: '2026-08-31', by: 'month', cmp: true })
    expect(mcdo.clientName).toBe(MCDO_CLIENT_NAME)
    const o = PRESETS.find((p) => p.id === 'open-oldest')!
    expect(o.params(TODAY)).toMatchObject({ stage: ['open'], basis: 'filed', from: '2026-03-08' })
    expect(o.view).toBe('board')
    const t = PRESETS.find((p) => p.id === 'this-month')!
    expect(t.params(TODAY)).toMatchObject({ by: 'day', from: '2026-09-01', to: TODAY })
    expect(t.allClients).toBe(true)
  })

  it('identifies a preset client by clients.name, never by a hardcoded id', () => {
    for (const p of PRESETS) if (p.clientName !== undefined) expect(p.clientName).not.toMatch(UUID_RE)
    expect(MCDO_CLIENT_NAME).not.toMatch(UUID_RE)
    // The other half of the pair IS an id, and is the thing that must not end up in a
    // preset — pinned here so the two can never be swapped unnoticed.
    expect(MCDO_CLIENT_ID).toMatch(UUID_RE)
  })

  it('never lets a preset write the client field itself', () => {
    for (const p of PRESETS) expect(Object.keys(p.params(TODAY))).not.toContain('client')
  })
})

describe('presetParams', () => {
  const MCDO_ROW = { id: MCDO_CLIENT_ID, name: MCDO_CLIENT_NAME }
  const OTHER = { id: '1aac2425-900a-4f09-a814-991b618759ad', name: 'Planet Sports' }
  const CLIENTS = [OTHER, MCDO_ROW]
  const find = (id: string) => PRESETS.find((p) => p.id === id)!

  it("resolves the McDo preset to null, which is this page's own way of saying McDonald's", () => {
    // NOT the uuid: `client: null` already means McDonald's here (unlike uir_stats, where
    // null means every client), so the URL this preset redirects to carries no `client`
    // param — exactly what it carried before the clientName refactor.
    const out = presetParams(find('mcdo-monthly'), TODAY, CLIENTS)
    expect(out.client).toBeNull()
    expect(serializeCiStatsParams(out, TODAY).has('client')).toBe(false)
  })

  it('reads a named client out of the clients list rather than a constant', () => {
    // The arm that fails if anyone "simplifies" the resolver back to a hardcoded id.
    // Same name, a different id (a preview branch, a reseeded local stack).
    const preset = { ...find('mcdo-monthly'), clientName: 'Planet Sports' }
    expect(presetParams(preset, TODAY, CLIENTS).client).toBe(OTHER.id)
    const reseeded = [{ ...OTHER, id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }]
    expect(presetParams(preset, TODAY, reseeded).client).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
  })

  it("a clientName this database has no row for covers EVERY client, never McDonald's", () => {
    // An unmatched client filter is no filter. Falling through to `null` would quietly
    // relabel the report as McDonald's, which is the failure this branch exists to avoid.
    const preset = { ...find('mcdo-monthly'), clientName: 'A Client That Was Renamed' }
    expect(presetParams(preset, TODAY, CLIENTS).client).toBe('all')
  })

  it('no clientName means the page default (McDonald\'s); allClients means every client', () => {
    expect(presetParams(find('open-oldest'), TODAY, CLIENTS).client).toBeNull()
    expect(presetParams(find('this-month'), TODAY, CLIENTS).client).toBe('all')
  })

  it('carries the preset filters and the defaults for everything else', () => {
    expect(presetParams(find('mcdo-monthly'), TODAY, CLIENTS)).toMatchObject({
      from: '2026-08-01', to: '2026-08-31', by: 'month', cmp: true, basis: 'incident',
    })
    // Nothing the visitor had filtered before leaks in: a preset is a fixed report.
    expect(presetParams(find('mcdo-monthly'), TODAY, CLIENTS).owner).toBeNull()
  })
})

describe('resolveOwnerMe', () => {
  it("resolves the literal 'me' to the viewer's id; leaves every other owner value alone", () => {
    const base: CiStatsParams = { ...parseCiStatsParams(new URLSearchParams(''), TODAY) }
    const UID = '22222222-2222-4222-8222-222222222222'
    expect(resolveOwnerMe({ ...base, owner: 'me' }, UID).owner).toBe(UID)
    const realUuid = { ...base, owner: '33333333-3333-4333-8333-333333333333' }
    expect(resolveOwnerMe(realUuid, UID)).toBe(realUuid)          // unchanged — same reference, no owner==='me'
    const nullOwner = { ...base, owner: null }
    expect(resolveOwnerMe(nullOwner, UID)).toBe(nullOwner)        // unchanged
    const junk = { ...base, owner: 'meme' }
    expect(resolveOwnerMe(junk, UID).owner).toBe('meme')          // not a substring match — left alone
  })
})

describe('open_as_of — the as-of boundary of a stock-series drill', () => {
  const TODAY_ = '2026-09-14'

  it('round-trips through the URL and reaches the RPC under its snake_case name', () => {
    const p = parseCiStatsParams(new URLSearchParams('open_as_of=2026-08-24'), TODAY_)
    expect(p.openAsOf).toBe('2026-08-24')
    expect(serializeCiStatsParams(p, TODAY_).get('open_as_of')).toBe('2026-08-24')
    expect(toRpcInput(p, { mcdoClientId: null, targets: DEFAULT_TARGETS }).open_as_of).toBe('2026-08-24')
  })

  it('is absent by default, and absent from the URL when it is null', () => {
    const p = parseCiStatsParams(new URLSearchParams(''), TODAY_)
    expect(p.openAsOf).toBeNull()
    expect(serializeCiStatsParams(p, TODAY_).has('open_as_of')).toBe(false)
    expect(toRpcInput(p, { mcdoClientId: null, targets: DEFAULT_TARGETS }).open_as_of).toBeUndefined()
  })

  it('rejects a value that is not a date — the RPC casts it to ::date and would 500 the page', () => {
    for (const junk of ['yesterday', '2026-13-99x', '1', 'DROP']) {
      expect(parseCiStatsParams(new URLSearchParams(`open_as_of=${junk}`), TODAY_).openAsOf).toBeNull()
    }
  })

  it('never reaches ci_stats_now, which has no date window for it to mean anything against', () => {
    const p = parseCiStatsParams(new URLSearchParams('open_as_of=2026-08-24'), TODAY_)
    expect(toNowRpcInput(p, { mcdoClientId: null, targets: DEFAULT_TARGETS }).open_as_of).toBeUndefined()
  })
})

describe('an All range (earliest record .. today)', () => {
  const from = '2026-05-05', to = '2026-11-06'
  it('round-trips through the URL as a plain from/to pair, with the auto grouping left implicit', () => {
    const p = parseCiStatsParams(new URLSearchParams(`from=${from}&to=${to}`), to)
    expect(p).toMatchObject({ from, to, by: 'month' })
    const q = serializeCiStatsParams(p, to)
    expect(q.get('from')).toBe(from)
    expect(q.get('to')).toBe(to)
    expect(q.has('by')).toBe(false)
    expect(parseCiStatsParams(q, to)).toMatchObject({ from, to, by: 'month' })
  })
  it('reaches the RPC as concrete dates, never an open range', () => {
    const p = parseCiStatsParams(new URLSearchParams(`from=${from}&to=${to}`), to)
    expect(toRpcInput(p, { mcdoClientId: null, targets: DEFAULT_TARGETS })).toMatchObject({ from, to, by: 'month' })
  })
  it('its previous window ends the day before it starts, entirely before the earliest record', () => {
    expect(previousWindow(from, to).to).toBe('2026-05-04')
  })
})

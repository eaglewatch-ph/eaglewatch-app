// lib/uir-stats/params.test.ts
import { describe, it, expect } from 'vitest'
import {
  parseUirStatsParams, serializeUirStatsParams, autoGroupBy, previousWindow,
  defaultRange, toRpcInput, PRESETS, presetParams, type UirStatsParams,
} from './params'
import { MCDO_CLIENT_ID, MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'

const TODAY = '2026-09-03'

describe('defaultRange', () => {
  it('is the last 30 PHT days ending today', () => {
    expect(defaultRange(TODAY)).toEqual({ from: '2026-08-05', to: '2026-09-03' })
  })
})

describe('autoGroupBy', () => {
  it('picks day up to 45 days, week up to 183, else month', () => {
    expect(autoGroupBy('2026-08-01', '2026-09-03')).toBe('day')
    expect(autoGroupBy('2026-05-01', '2026-09-03')).toBe('week')
    expect(autoGroupBy('2026-01-01', '2026-09-03')).toBe('month')
  })
})

describe('previousWindow', () => {
  it('is the same length immediately before', () => {
    expect(previousWindow('2026-08-05', '2026-09-03')).toEqual({ from: '2026-07-06', to: '2026-08-04' })
  })
})

describe('parseUirStatsParams', () => {
  it('applies defaults on an empty query', () => {
    const p = parseUirStatsParams(new URLSearchParams(''), TODAY)
    expect(p.from).toBe('2026-08-05')
    expect(p.to).toBe('2026-09-03')
    expect(p.by).toBe('day')
    expect(p.basis).toBe('incident')
    expect(p.cmp).toBe(false)
    expect(p.status).toEqual(['pending', 'for_revision', 'approved', 'rejected'])
    expect(p.risk).toBeNull()
    expect(p.client).toBeNull()
    expect(p.agency).toBeNull()
    expect(p.tbl).toEqual([])
  })
  it('reads every filter and ignores junk values', () => {
    const p = parseUirStatsParams(new URLSearchParams(
      'from=2026-05-01&to=2026-05-31&by=week&basis=decided&cmp=1&status=approved,rejected,bogus'
      + '&risk=red,blue&client=c1&area=NCR&city=Caloocan&region=NORTH&pc=HENRY&det=d1&store=s1'
      + '&sa=sa1&guard=g1&reviewer=r1&type=CCTV,Lightings&agency=1&ctrl=0&photos=1&tbl=period,risk'), TODAY)
    expect(p).toMatchObject({
      from: '2026-05-01', to: '2026-05-31', by: 'week', basis: 'decided', cmp: true,
      status: ['approved', 'rejected'], risk: ['red', 'blue'], client: 'c1', area: 'NCR',
      city: 'Caloocan', region: 'NORTH', pc: 'HENRY', det: 'd1', store: 's1', sa: 'sa1',
      guard: 'g1', reviewer: 'r1', type: ['CCTV', 'Lightings'], agency: true, ctrl: false,
      photos: true, tbl: ['period', 'risk'],
    })
  })
  it('falls back to defaults when from/to are malformed or reversed', () => {
    const p = parseUirStatsParams(new URLSearchParams('from=2026-09-10&to=2026-09-01'), TODAY)
    expect(p.from).toBe('2026-08-05')
    expect(p.to).toBe('2026-09-03')
    expect(parseUirStatsParams(new URLSearchParams('from=nope&to=2026-09-01'), TODAY).from).toBe('2026-08-05')
  })
  it('excludes pending when basis is decided', () => {
    const p = parseUirStatsParams(new URLSearchParams('basis=decided'), TODAY)
    expect(p.status).toEqual(['for_revision', 'approved', 'rejected'])
  })
})

describe('serializeUirStatsParams', () => {
  it('round-trips and omits defaults', () => {
    const p = parseUirStatsParams(new URLSearchParams('from=2026-05-01&to=2026-05-31&risk=red&cmp=1'), TODAY)
    const sp = serializeUirStatsParams(p, TODAY)
    expect(sp.toString()).toBe('from=2026-05-01&to=2026-05-31&cmp=1&risk=red')
    expect(parseUirStatsParams(sp, TODAY)).toEqual(p)
  })
})

describe('toRpcInput', () => {
  it('includes scope arrays only when scoped, and drops nulls', () => {
    const p = parseUirStatsParams(new URLSearchParams('from=2026-05-01&to=2026-05-31&risk=red&agency=1'), TODAY)
    expect(toRpcInput(p, { storeIds: null, detachmentIds: null })).toEqual({
      from: '2026-05-01', to: '2026-05-31', by: 'day', basis: 'incident',
      status: ['pending', 'for_revision', 'approved', 'rejected'], risk: ['red'], agency: true,
    })
    expect(toRpcInput(p, { storeIds: ['s1'], detachmentIds: [] })).toMatchObject({ store_ids: ['s1'], detachment_ids: [] })
  })

  it('omits include_reviewers unless the server explicitly asks for it', () => {
    const p = parseUirStatsParams(new URLSearchParams(''), TODAY)
    const scope = { storeIds: null, detachmentIds: null }
    expect('include_reviewers' in toRpcInput(p, scope)).toBe(false)
    expect('include_reviewers' in toRpcInput(p, scope, {})).toBe(false)
    expect('include_reviewers' in toRpcInput(p, scope, { includeReviewers: false })).toBe(false)
    expect(toRpcInput(p, scope, { includeReviewers: true }).include_reviewers).toBe(true)
  })

  it('cannot be turned on from the URL', () => {
    const p = parseUirStatsParams(new URLSearchParams('include_reviewers=1&reviewer=r1'), TODAY)
    expect('include_reviewers' in toRpcInput(p, { storeIds: null, detachmentIds: null })).toBe(false)
  })

  // The test above proved the reviewer TABLE stayed off, but said nothing about the
  // reviewer FILTER, which used to be forwarded unconditionally — so an SA who typed
  // `?reviewer=<uuid>` had it applied. The dimension is admin-only (spec §3), and that
  // has to hold at the data boundary, not only in StatsFilterBar's `isAdmin &&`.
  it('drops the reviewer filter for a caller who may not see reviewers', () => {
    const p = parseUirStatsParams(new URLSearchParams('reviewer=r1'), TODAY)
    const scope = { storeIds: null, detachmentIds: null }
    expect('reviewer' in toRpcInput(p, scope)).toBe(false)
    expect('reviewer' in toRpcInput(p, scope, {})).toBe(false)
    expect('reviewer' in toRpcInput(p, scope, { includeReviewers: false })).toBe(false)
  })

  it('keeps the reviewer filter for an admin', () => {
    const p = parseUirStatsParams(new URLSearchParams('reviewer=r1'), TODAY)
    const scope = { storeIds: null, detachmentIds: null }
    expect(toRpcInput(p, scope, { includeReviewers: true }).reviewer).toBe('r1')
  })
})

describe('PRESETS', () => {
  it('has the three fixed presets with resolvable params', () => {
    expect(PRESETS.map((x) => x.id)).toEqual(['mcdo-monthly', 'my-backlog', 'this-month'])
    const m = PRESETS[0].params(TODAY)
    expect(m).toMatchObject({ by: 'month', status: ['approved'], cmp: true, from: '2026-08-01', to: '2026-08-31' })
    expect(PRESETS[2].params(TODAY)).toMatchObject({ from: '2026-09-01', to: '2026-09-03', by: 'day' })
  })

  // The McDo preset names its client; it does not identify it. A uuid here would
  // pick the right `clients` row on production and the WRONG one (or none) on every
  // other database, because supabase/seed/*.sql create McDonald's fresh each reset —
  // and the failure is silent: an unmatched client filter is no filter, so "McDo
  // monthly client report" quietly becomes every client's report.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

  it('identifies a preset client by clients.name, never by a hardcoded id', () => {
    for (const p of PRESETS) {
      if (p.clientName === undefined) continue
      expect(p.clientName).not.toMatch(UUID_RE)
    }
    expect(PRESETS.find((p) => p.id === 'mcdo-monthly')?.clientName).toBe(MCDO_CLIENT_NAME)
    expect(MCDO_CLIENT_NAME).not.toMatch(UUID_RE)
    // The other half of the pair IS an id, and is the thing that must not end up in a
    // preset — pinned here so the two can never be swapped unnoticed.
    expect(MCDO_CLIENT_ID).toMatch(UUID_RE)
  })

  it('never lets a preset write the client id field itself', () => {
    for (const p of PRESETS) {
      expect(Object.keys(p.params(TODAY))).not.toContain('client')
    }
  })
})

describe('presetParams', () => {
  const MCDO = { id: '68b884c5-3658-43e8-b386-bbe68c14022e', name: MCDO_CLIENT_NAME }
  const OTHER = { id: '1aac2425-900a-4f09-a814-991b618759ad', name: 'Planet Sports' }
  const CLIENTS = [OTHER, MCDO]
  const mcdoPreset = PRESETS.find((p) => p.id === 'mcdo-monthly')!

  it('resolves the named client to THAT client row and no other', () => {
    const out = presetParams(mcdoPreset, TODAY, CLIENTS)
    expect(out.client).toBe(MCDO.id)
    expect(out.client).not.toBe(OTHER.id)
  })

  it('reads the id out of the clients list rather than a constant', () => {
    // Same name, a different id (a preview branch, a reseeded local stack): the
    // preset must follow the database it is given. This is the arm that fails if
    // anyone "simplifies" the resolver back to MCDO_CLIENT_ID.
    const reseeded = [{ ...MCDO, id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }]
    expect(presetParams(mcdoPreset, TODAY, reseeded).client).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    expect(presetParams(mcdoPreset, TODAY, reseeded).client).not.toBe(MCDO_CLIENT_ID)
  })

  it('carries the preset filters and the defaults for everything else', () => {
    const out = presetParams(mcdoPreset, TODAY, CLIENTS)
    expect(out).toMatchObject({
      from: '2026-08-01', to: '2026-08-31', by: 'month', status: ['approved'], cmp: true, basis: 'incident',
    })
    // A preset with no client leaves the filter off rather than inheriting one.
    expect(presetParams(PRESETS.find((p) => p.id === 'this-month')!, TODAY, CLIENTS).client).toBeNull()
  })

  it('falls back to every client when this database has no row with that name', () => {
    expect(presetParams(mcdoPreset, TODAY, [OTHER]).client).toBeNull()
  })

  it('round-trips through the URL as a client id', () => {
    const sp = serializeUirStatsParams(presetParams(mcdoPreset, TODAY, CLIENTS), TODAY)
    expect(sp.get('client')).toBe(MCDO.id)
    expect(sp.get('by')).toBe('month')
    expect(sp.get('status')).toBe('approved')
    expect(sp.get('cmp')).toBe('1')
    expect(parseUirStatsParams(sp, TODAY).client).toBe(MCDO.id)
  })
})

describe('PR2 drill filters: hour, dow, gps', () => {
  const TODAY = '2026-09-04'
  it('parses hour 0-23, dow 1-7, gps tri-state and drops out-of-range values', () => {
    const p = parseUirStatsParams(new URLSearchParams('hour=20&dow=6&gps=1'), TODAY)
    expect(p.hour).toBe(20); expect(p.dow).toBe(6); expect(p.gps).toBe(true)
    const bad = parseUirStatsParams(new URLSearchParams('hour=24&dow=0&gps=maybe'), TODAY)
    expect(bad.hour).toBeNull(); expect(bad.dow).toBeNull(); expect(bad.gps).toBeNull()
    expect(parseUirStatsParams(new URLSearchParams('hour=0&dow=7&gps=0'), TODAY)).toMatchObject({ hour: 0, dow: 7, gps: false })
  })
  it('round-trips through serialize and reaches the RPC input', () => {
    const p = parseUirStatsParams(new URLSearchParams('hour=20&dow=6&gps=0'), TODAY)
    const sp = serializeUirStatsParams(p, TODAY)
    expect(sp.get('hour')).toBe('20'); expect(sp.get('dow')).toBe('6'); expect(sp.get('gps')).toBe('0')
    const rpc = toRpcInput(p, { storeIds: null, detachmentIds: null })
    expect(rpc).toMatchObject({ hour: 20, dow: 6, gps: false })
    const none = toRpcInput(parseUirStatsParams(new URLSearchParams(''), TODAY), { storeIds: null, detachmentIds: null })
    expect(none).not.toHaveProperty('hour'); expect(none).not.toHaveProperty('dow'); expect(none).not.toHaveProperty('gps')
  })
})

describe('an All range (earliest record .. today)', () => {
  const from = '2026-04-29', to = '2026-11-06'
  it('round-trips through the URL as a plain from/to pair, with the auto grouping left implicit', () => {
    const p = parseUirStatsParams(new URLSearchParams(`from=${from}&to=${to}`), to)
    expect(p).toMatchObject({ from, to, by: 'month' })
    const q = serializeUirStatsParams(p, to)
    expect(q.get('from')).toBe(from)
    expect(q.get('to')).toBe(to)
    expect(q.has('by')).toBe(false)
    expect(parseUirStatsParams(q, to)).toMatchObject({ from, to, by: 'month' })
  })
  it('reaches the RPC as concrete dates, never an open range', () => {
    const p = parseUirStatsParams(new URLSearchParams(`from=${from}&to=${to}`), to)
    expect(toRpcInput(p, { storeIds: null, detachmentIds: null })).toMatchObject({ from, to, by: 'month' })
  })
  it('its previous window ends the day before it starts, entirely before the earliest record', () => {
    expect(previousWindow(from, to).to).toBe('2026-04-28')
  })
})

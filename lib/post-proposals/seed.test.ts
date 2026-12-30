// lib/post-proposals/seed.test.ts
import { describe, it, expect } from 'vitest'
import { seedFromIdof, parsePaste, cloneItems, refreshReopenedItems, nextPostCode } from './seed'
import { WEEKDAYS, type LivePost, type ProposalItem } from './types'
import type { IdofEntry } from '@/types/master-lists'

const idof = (o: Partial<IdofEntry>): IdofEntry => ({
  id: 'i1', detachment_id: 'd1', post_assignment: '', request_type: 'increase', shift: 'day',
  post_type: 'permanent', request_date: null, start_date: '2026-01-01', end_date: null, hours_per_day: 12,
  idof_number: null, idof_type: null,
  mon_count: 0, tue_count: 0, wed_count: 0, thu_count: 0, fri_count: 0, sat_count: 0, sun_count: 0,
  mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0, sun_ds_count: 0,
  mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0, sun_ns_count: 0,
  remarks: null, attachment_url: null, photo_urls: [], created_at: '', created_by: null,
  flag_missing_data_reason: null,
  ...o,
})

const live = (o: Partial<LivePost>): LivePost => ({
  id: 'p1', post_code: 'P1', post_name: 'Lobby', display_order: 10, shift_filter: 'DS', command_role: null,
  days_active: [...WEEKDAYS], post_type: 'permanent',
  is_active: true, updated_at: 't', area_id: null, area_name: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null, ...o,
})
const item = (o: Partial<ProposalItem>): ProposalItem => ({
  clientKey: 'k', op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
  post_code: 'X', post_name: 'X', shift_filter: 'DS', command_role: null,
  days_active: ['monday'], post_type: 'permanent', area_id: null, area_name: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null, ...o,
})

describe('seedFromIdof', () => {
  it('Eton-shaped: 76 DS + 58 NS every day of the week -> 134 items, all 7-day', () => {
    const dsIdof = idof({
      id: 'ds', shift: 'day', post_type: 'permanent',
      mon_ds_count: 76, tue_ds_count: 76, wed_ds_count: 76, thu_ds_count: 76, fri_ds_count: 76, sat_ds_count: 76, sun_ds_count: 76,
    })
    const nsIdof = idof({
      id: 'ns', shift: 'night', post_type: 'permanent',
      mon_ns_count: 58, tue_ns_count: 58, wed_ns_count: 58, thu_ns_count: 58, fri_ns_count: 58, sat_ns_count: 58, sun_ns_count: 58,
    })
    const items = seedFromIdof([dsIdof, nsIdof], '2026-09-14')
    expect(items).toHaveLength(134)
    const ds = items.filter(i => i.shift_filter === 'DS')
    const ns = items.filter(i => i.shift_filter === 'NS')
    expect(ds).toHaveLength(76)
    expect(ns).toHaveLength(58)
    expect(ds.every(i => i.days_active.length === 7)).toBe(true)
    expect(ns.every(i => i.days_active.length === 7)).toBe(true)
    expect(ds.map(i => i.post_code)[0]).toBe('DS-01')
    expect(ds.map(i => i.post_code)[75]).toBe('DS-76')
    expect(items.every(i => i.post_type === 'permanent' && i.op === 'create')).toBe(true)
    expect(items.every(i => i.post_name === i.post_code)).toBe(true)
  })

  it('10 weekdays / 8 weekend DS -> 10 items, #9 and #10 Mon-Fri only', () => {
    const dsIdof = idof({
      id: 'ds', shift: 'day', post_type: 'permanent',
      mon_ds_count: 10, tue_ds_count: 10, wed_ds_count: 10, thu_ds_count: 10, fri_ds_count: 10,
      sat_ds_count: 8, sun_ds_count: 8,
    })
    const items = seedFromIdof([dsIdof], '2026-09-14')
    expect(items).toHaveLength(10)
    expect(items.map(i => i.post_code)).toEqual([
      'DS-01', 'DS-02', 'DS-03', 'DS-04', 'DS-05', 'DS-06', 'DS-07', 'DS-08', 'DS-09', 'DS-10',
    ])
    for (const i of items.slice(0, 8)) expect(i.days_active).toHaveLength(7)
    const ninth = items.find(i => i.post_code === 'DS-09')!
    const tenth = items.find(i => i.post_code === 'DS-10')!
    expect(ninth.days_active.sort()).toEqual(['friday', 'monday', 'thursday', 'tuesday', 'wednesday'].sort())
    expect(tenth.days_active.sort()).toEqual(['friday', 'monday', 'thursday', 'tuesday', 'wednesday'].sort())
    expect(ninth.days_active).not.toContain('saturday')
    expect(ninth.days_active).not.toContain('sunday')
  })

  it('produces no items for a shift with zero authorization', () => {
    const items = seedFromIdof([], '2026-09-14')
    expect(items).toEqual([])
  })

  it('honors a custom codePrefix', () => {
    const dsIdof = idof({ id: 'ds', shift: 'day', post_type: 'permanent', mon_ds_count: 2, tue_ds_count: 2, wed_ds_count: 2, thu_ds_count: 2, fri_ds_count: 2, sat_ds_count: 2, sun_ds_count: 2 })
    const items = seedFromIdof([dsIdof], '2026-09-14', { codePrefix: { DS: 'DAY', NS: 'NIGHT' } })
    expect(items.map(i => i.post_code)).toEqual(['DAY-1', 'DAY-2'])
  })
})

describe('parsePaste', () => {
  it('parses a "Daily" row (tab-separated)', () => {
    const rows = parsePaste('DS-01\tLobby\tDS\tDaily\t07:00\t19:00\t\t', [])
    expect(rows).toHaveLength(1)
    expect(rows[0].errors).toEqual([])
    expect(rows[0].item?.days_active).toHaveLength(7)
    expect(rows[0].item?.ds_start).toBe('07:00:00')
    expect(rows[0].item?.ds_end).toBe('19:00:00')
    expect(rows[0].item?.shift_filter).toBe('DS')
  })

  it('parses a "Mon-Fri" range row (tab-separated)', () => {
    const rows = parsePaste('DS-02\tGate\tday\tMon-Fri\t7:00 AM\t7:00 PM\t\t', [])
    expect(rows[0].errors).toEqual([])
    expect(rows[0].item?.days_active).toEqual(['monday', 'tuesday', 'wednesday', 'thursday', 'friday'])
    expect(rows[0].item?.ds_start).toBe('07:00:00')
    expect(rows[0].item?.ds_end).toBe('19:00:00')
  })

  it('parses a "Mon,Wed,Fri" explicit-list row (tab-separated)', () => {
    const rows = parsePaste('NS-01\tPatrol\tNS\tMon,Wed,Fri\t\t\t19:00\t07:00', [])
    expect(rows[0].errors).toEqual([])
    expect(rows[0].item?.days_active).toEqual(['monday', 'wednesday', 'friday'])
    expect(rows[0].item?.shift_filter).toBe('NS')
    expect(rows[0].item?.ns_start).toBe('19:00:00')
    expect(rows[0].item?.ns_end).toBe('07:00:00')
  })

  it('parses a Sat-Sun range that wraps (comma-delimited row)', () => {
    const rows = parsePaste('DS-03,Weekend Post,DS,Sat-Sun,08:00,20:00,,', [])
    expect(rows[0].errors).toEqual([])
    expect(rows[0].item?.days_active).toEqual(['saturday', 'sunday'])
  })

  it('reports a per-row error for a bad shift, without throwing', () => {
    const rows = parsePaste('DS-04\tGate\tXYZ\tDaily\t\t\t\t', [])
    expect(rows[0].item).toBeNull()
    expect(rows[0].errors.some(e => e.includes('shift'))).toBe(true)
  })

  it('reports a per-row error for a code already in existingCodes', () => {
    const rows = parsePaste('DS-01\tLobby\tDS\tDaily\t\t\t\t', ['ds-01'])
    expect(rows[0].item).toBeNull()
    expect(rows[0].errors.some(e => e.includes('already exists'))).toBe(true)
  })

  it('skips an optional header row', () => {
    const rows = parsePaste(
      'Code\tName\tShift\tDays\tDS In\tDS Out\tNS In\tNS Out\nDS-01\tLobby\tDS\tDaily\t\t\t\t',
      [],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].item?.post_code).toBe('DS-01')
  })

  it('rejects a within-paste duplicate code across two lines', () => {
    const rows = parsePaste('DS-01\tLobby\tDS\tDaily\t\t\t\t\nDS-01\tLobby 2\tDS\tDaily\t\t\t\t', [])
    expect(rows).toHaveLength(2)
    expect(rows[0].errors).toEqual([])
    expect(rows[1].errors.some(e => e.includes('already exists'))).toBe(true)
  })

  it('errors on a half-filled DS time pair', () => {
    const rows = parsePaste('DS-01\tLobby\tDS\tDaily\t07:00\t\t\t', [])
    expect(rows[0].item).toBeNull()
    expect(rows[0].errors.some(e => e.includes('DS in/out'))).toBe(true)
  })
})

describe('cloneItems', () => {
  it('clones ProposalItem[] as fresh creates with post_id null', () => {
    const out = cloneItems(
      [item({ clientKey: 'a', op: 'update', post_id: 'p9', post_code: 'DS-01', post_name: 'Gate' })],
      { existingCodes: [], hasDc: false, hasAdc: false },
    )
    expect(out).toHaveLength(1)
    expect(out[0].op).toBe('create')
    expect(out[0].post_id).toBeNull()
    expect(out[0].post_code).toBe('DS-01')
  })

  it('clones LivePost[] as fresh creates, dropping area_id but keeping area_name', () => {
    const out = cloneItems(
      [live({ id: 'p1', post_code: 'DS-01', area_id: 'area-1', area_name: 'North Wing' })],
      { existingCodes: [], hasDc: false, hasAdc: false },
    )
    expect(out[0].area_id).toBeNull()
    expect(out[0].area_name).toBe('North Wing')
  })

  it('suffixes a colliding code -2, -3, ...', () => {
    const out = cloneItems(
      [
        item({ clientKey: 'a', post_code: 'DS-01' }),
        item({ clientKey: 'b', post_code: 'DS-01' }),
      ],
      { existingCodes: ['DS-01'], hasDc: false, hasAdc: false },
    )
    expect(out.map(i => i.post_code)).toEqual(['DS-01-2', 'DS-01-3'])
  })

  it('keeps command_role dc only if the target lacks a dc, drops it for a second dc source item', () => {
    const out = cloneItems(
      [
        item({ clientKey: 'a', post_code: 'DC-1', command_role: 'dc' }),
        item({ clientKey: 'b', post_code: 'DC-2', command_role: 'dc' }),
      ],
      { existingCodes: [], hasDc: false, hasAdc: false },
    )
    expect(out[0].command_role).toBe('dc')
    expect(out[1].command_role).toBeNull()
  })

  it('drops command_role dc entirely when the target already has one', () => {
    const out = cloneItems(
      [item({ clientKey: 'a', post_code: 'DC-1', command_role: 'dc' })],
      { existingCodes: [], hasDc: true, hasAdc: false },
    )
    expect(out[0].command_role).toBeNull()
  })

  it('keeps command_role adc independently of dc', () => {
    const out = cloneItems(
      [item({ clientKey: 'a', post_code: 'ADC-1', command_role: 'adc' })],
      { existingCodes: [], hasDc: true, hasAdc: false },
    )
    expect(out[0].command_role).toBe('adc')
  })
})

describe('refreshReopenedItems', () => {
  const upd = (o: Partial<ProposalItem>) => item({ clientKey: 'u', op: 'update', post_id: 'p1', post_code: 'P1', expected_updated_at: 'old', ...o })

  // Catches #3058: the copied stamp is older than the live post, so approval fails with EWT01.
  it('restamps an update with the live updated_at and flags that the post changed', () => {
    const out = refreshReopenedItems([upd({})], [live({ id: 'p1', updated_at: 'new' })])
    expect(out.items[0].expected_updated_at).toBe('new')
    expect(out.changes).toEqual(['P1: post changed since the rejected proposal — check this change'])
  })

  it('restamps silently when the live post is unchanged', () => {
    const out = refreshReopenedItems([upd({ expected_updated_at: 't' })], [live({ id: 'p1', updated_at: 't' })])
    expect(out.items[0].expected_updated_at).toBe('t')
    expect(out.changes).toEqual([])
  })

  // Catches #3058 after a site merge: the post is no longer at this site, so approval cannot find it.
  it('drops update / deactivate items whose post is not at the site, or already inactive', () => {
    const out = refreshReopenedItems(
      [upd({ post_id: 'gone', post_code: 'G' }), upd({ op: 'deactivate', post_id: 'off', post_code: 'OFF' }), item({ clientKey: 'c', post_code: 'NEW' })],
      [live({ id: 'off', post_code: 'OFF', is_active: false })],
    )
    expect(out.items.map(i => i.post_code)).toEqual(['NEW'])
    expect(out.items[0].sort_order).toBe(0)
    expect(out.changes).toEqual(['G: post no longer at this site — change dropped', 'OFF: post no longer at this site — change dropped'])
  })

  // Catches #3052: a create carrying a DC the site already holds fails the one-role-per-site rule.
  it('strips a create command role the site already holds, and a second one in the list', () => {
    const out = refreshReopenedItems(
      [item({ clientKey: 'a', post_code: 'A', command_role: 'dc' }), item({ clientKey: 'b', post_code: 'B', command_role: 'adc' }), item({ clientKey: 'c', post_code: 'C', command_role: 'adc' })],
      [live({ id: 'p1', post_code: 'P1', command_role: 'dc' })],
    )
    expect(out.items.map(i => i.command_role)).toEqual([null, 'adc', null])
    expect(out.changes).toEqual(['A: duplicate command role removed', 'C: duplicate command role removed'])
  })

  // Catches over-stripping: moving the DC to a new post frees it in the after-state.
  it('keeps a create DC when the same proposal clears it from the current holder', () => {
    const out = refreshReopenedItems(
      [upd({ post_id: 'p1', expected_updated_at: 't', command_role: null }), item({ clientKey: 'n', post_code: 'NEW', command_role: 'dc' })],
      [live({ id: 'p1', updated_at: 't', command_role: 'dc' })],
    )
    expect(out.items[1].command_role).toBe('dc')
    expect(out.changes).toEqual([])
  })

  it('renames a create whose code a live post (even inactive) or an earlier item uses', () => {
    const out = refreshReopenedItems(
      [item({ clientKey: 'a', post_code: 'DS-01' }), item({ clientKey: 'b', post_code: 'DS-01' }), item({ clientKey: 'c', post_code: 'FREE' })],
      [live({ id: 'x', post_code: 'DS-01', is_active: false })],
    )
    expect(out.items.map(i => i.post_code)).toEqual(['DS-01-2', 'DS-01-3', 'FREE'])
    expect(out.changes).toEqual(['DS-01 → DS-01-2 (code already in use)', 'DS-01 → DS-01-3 (code already in use)'])
  })

  // Catches R1-B1: an update to a since-deactivated post is hidden in the editor, so a restamped one would
  // approve changes the filer cannot see.
  it('drops an update whose live post has since been deactivated', () => {
    const out = refreshReopenedItems([upd({ post_id: 'off', post_code: 'OFF' })], [live({ id: 'off', post_code: 'OFF', is_active: false })])
    expect(out.items).toEqual([])
    expect(out.changes).toEqual(['OFF: post no longer at this site — change dropped'])
  })

  // Catches R1-B2: the one-DC/ADC unique indexes cover inactive rows, so an inactive holder still blocks a create.
  it('strips a create command role that an inactive post, or a post this proposal deactivates, still holds', () => {
    const inactive = refreshReopenedItems(
      [item({ clientKey: 'a', post_code: 'A', command_role: 'dc' })],
      [live({ id: 'x', post_code: 'X', is_active: false, command_role: 'dc' })],
    )
    expect(inactive.items[0].command_role).toBeNull()
    const deactivated = refreshReopenedItems(
      [upd({ op: 'deactivate', post_id: 'p1', expected_updated_at: 't', note: 'closed' }), item({ clientKey: 'a', post_code: 'A', command_role: 'dc' })],
      [live({ id: 'p1', updated_at: 't', command_role: 'dc' })],
    )
    expect(deactivated.items[1].command_role).toBeNull()
    expect(deactivated.changes).toEqual(['A: duplicate command role removed'])
  })

  // Catches R1-B3: approval writes items in sort_order, so a create placed before the update that frees the role
  // hits the unique index first.
  it('strips a create command role when it comes before the update that clears the holder', () => {
    const out = refreshReopenedItems(
      [item({ clientKey: 'n', post_code: 'NEW', command_role: 'dc' }), upd({ post_id: 'p1', expected_updated_at: 't', command_role: null })],
      [live({ id: 'p1', updated_at: 't', command_role: 'dc' })],
    )
    expect(out.items[0].command_role).toBeNull()
    expect(out.changes).toEqual(['NEW: duplicate command role removed'])
  })

  // Catches R1-B4: renaming A away and then creating a new A is valid in apply order; it must not become A-2.
  it('keeps a create code that an earlier update in the same proposal frees', () => {
    const out = refreshReopenedItems(
      [upd({ post_id: 'p1', post_code: 'B', expected_updated_at: 't' }), item({ clientKey: 'n', post_code: 'A' })],
      [live({ id: 'p1', post_code: 'A', updated_at: 't' })],
    )
    expect(out.items.map(i => i.post_code)).toEqual(['B', 'A'])
    expect(out.changes).toEqual([])
  })

  // Catches R2-B1: a create pushed to A-2 by a code taken since filing must not land on the A-2 a later update renames to.
  it('picks a create suffix that a later update in the same proposal does not claim', () => {
    const out = refreshReopenedItems(
      [item({ clientKey: 'n', post_code: 'A' }), upd({ post_id: 'p2', post_code: 'A-2', expected_updated_at: 't' })],
      [live({ id: 'p1', post_code: 'A' }), live({ id: 'p2', post_code: 'B', updated_at: 't' })],
    )
    expect(out.items.map(i => i.post_code)).toEqual(['A-3', 'A-2'])
  })

  // Catches R2-B2: a create DC filed before an update that gives DC to another post would leave two holders.
  it('strips a create command role that a later update claims', () => {
    const out = refreshReopenedItems(
      [item({ clientKey: 'n', post_code: 'NEW', command_role: 'adc' }), upd({ post_id: 'p1', expected_updated_at: 't', command_role: 'adc' })],
      [live({ id: 'p1', updated_at: 't' })],
    )
    expect(out.items[0].command_role).toBeNull()
    expect(out.changes).toEqual(['NEW: duplicate command role removed'])
  })
})

describe('nextPostCode', () => {
  // Catches: a long numeric suffix counted as a Number: a wrong next code, or (at 2^53 itself) a loop that never ends and freezes the editor.
  it('counts a suffix too large for a Number exactly', () => {
    expect(nextPostCode('DS-9007199254740993', ['DS-9007199254740993'])).toBe('DS-9007199254740994')
    expect(nextPostCode('DS-9007199254740992', ['DS-9007199254740992'])).toBe('DS-9007199254740993')
    expect(nextPostCode('DS-007', ['DS-007', 'DS-008'])).toBe('DS-009')
  })
})

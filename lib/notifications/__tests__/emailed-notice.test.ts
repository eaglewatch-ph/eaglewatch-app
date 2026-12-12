import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  advanceCursorAndClearMarker, beginEmailedOccurrence, channelsForOccurrence, emailedMarkerKey, markerAfterEmail,
  occurrenceGen, parseEmailedMarker, readEmailedMarker, writeEmailedMarker,
} from '../emailed-notice'
import { fakeAppSettings } from './fake-app-settings'

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('occurrenceGen', () => {
  it('is stable for one cursor value and differs for another', () => {
    expect(occurrenceGen('a,b')).toBe(occurrenceGen('a,b'))
    expect(occurrenceGen('a,b')).not.toBe(occurrenceGen('a'))
    expect(occurrenceGen('')).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('parseEmailedMarker', () => {
  it.each([[null], [''], ['not json'], ['{"gen":1,"ids":[]}'], ['{"gen":"g","ids":[1]}'], ['"str"'], ['null']])('%s is no marker', (raw) => {
    expect(parseEmailedMarker(raw as string | null)).toBeNull()
  })
  it('parses a well-formed marker', () => {
    expect(parseEmailedMarker('{"gen":"g","ids":["x"]}')).toEqual({ gen: 'g', ids: ['x'] })
  })
})

describe('channelsForOccurrence (subset rule)', () => {
  const marker = markerAfterEmail(null, 'cursor-0', ['G1', 'G2'])
  it('same cursor generation + same ids => in-app only', () => {
    expect(channelsForOccurrence(marker, 'cursor-0', ['G1', 'G2'])).toEqual(['in_app'])
  })
  it('set shrank (subset of the emailed ids) => in-app only', () => {
    expect(channelsForOccurrence(marker, 'cursor-0', ['G1'])).toEqual(['in_app'])
  })
  it('any genuinely new id => full send', () => {
    expect(channelsForOccurrence(marker, 'cursor-0', ['G1', 'G3'])).toBeUndefined()
  })
  it('a different cursor generation (recurrence after the cursor moved) => full send', () => {
    expect(channelsForOccurrence(marker, 'cursor-1', ['G1'])).toBeUndefined()
  })
  it('no marker / cleared marker / no ids => full send', () => {
    expect(channelsForOccurrence(null, 'cursor-0', ['G1'])).toBeUndefined()
    expect(channelsForOccurrence('', 'cursor-0', ['G1'])).toBeUndefined()
    expect(channelsForOccurrence(marker, 'cursor-0', [])).toBeUndefined()
  })
})

describe('markerAfterEmail', () => {
  it('unions ids with an earlier marker of the same occurrence', () => {
    const first = markerAfterEmail(null, 'c', ['b', 'a'])
    expect(parseEmailedMarker(first)?.ids).toEqual(['a', 'b'])
    expect(parseEmailedMarker(markerAfterEmail(first, 'c', ['c']))?.ids).toEqual(['a', 'b', 'c'])
  })
  it('starts over when the earlier marker belongs to another generation', () => {
    const first = markerAfterEmail(null, 'c0', ['a'])
    expect(parseEmailedMarker(markerAfterEmail(first, 'c1', ['z']))?.ids).toEqual(['z'])
  })
})

describe('marker I/O', () => {
  it('reads "" as no marker and a stored value back', async () => {
    const s = fakeAppSettings({ 'k.emailed_occurrence': '' })
    expect(await readEmailedMarker(s, 'k.emailed_occurrence')).toBeNull()
    await writeEmailedMarker(s, 'k.emailed_occurrence', 'v')
    expect(await readEmailedMarker(s, 'k.emailed_occurrence')).toBe('v')
  })
  it('a read error or throw is logged and answered with null (=> a full send)', async () => {
    const s = fakeAppSettings({ m: 'v' })
    s.failRead = true
    expect(await readEmailedMarker(s, 'm')).toBeNull()
    s.failRead = false; s.throwRead = true
    expect(await readEmailedMarker(s, 'm')).toBeNull()
    expect(console.error).toHaveBeenCalledTimes(2)
  })
  it('a write error is swallowed (logged only)', async () => {
    const s = fakeAppSettings()
    s.failUpsert = () => true
    await expect(writeEmailedMarker(s, 'm', 'v')).resolves.toBeUndefined()
    expect(console.error).toHaveBeenCalledWith('[emailed-notice] marker write failed', expect.objectContaining({ code: '57014' }))
  })
  it('the marker key rides on the cursor key', () => {
    expect(emailedMarkerKey('a.b')).toBe('a.b.emailed_occurrence')
  })
})

describe('advanceCursorAndClearMarker', () => {
  it('writes the cursor and resets the marker in ONE upsert call', async () => {
    const s = fakeAppSettings({ cur: 'old', 'cur.emailed_occurrence': 'mark' })
    await advanceCursorAndClearMarker(s, 'cur', 'new', 'cur.emailed_occurrence')
    expect(s.upserts).toEqual([[{ key: 'cur', value: 'new' }, { key: 'cur.emailed_occurrence', value: '' }]])
    expect(s.get('cur')).toBe('new')
    expect(s.get('cur.emailed_occurrence')).toBe('')
  })
  it('an error throws with the code only and leaves BOTH rows unchanged', async () => {
    const s = fakeAppSettings({ cur: 'old', 'cur.emailed_occurrence': 'mark' })
    s.failUpsert = () => true
    await expect(advanceCursorAndClearMarker(s, 'cur', 'new', 'cur.emailed_occurrence')).rejects.toThrow('app_settings cursor upsert failed (code 57014)')
    expect(s.get('cur')).toBe('old')
    expect(s.get('cur.emailed_occurrence')).toBe('mark')
  })
})

describe('beginEmailedOccurrence', () => {
  it('records the marker only after an accepted email, then restricts the retry of the same occurrence', async () => {
    const s = fakeAppSettings()
    const first = await beginEmailedOccurrence(s, 'cur', 'c0', ['G1'])
    expect(first.restrictChannels).toBeUndefined()
    await first.record({ emailSent: false })
    expect(s.upserts).toHaveLength(0)
    await first.record({ emailSent: true })
    const retry = await beginEmailedOccurrence(s, 'cur', 'c0', ['G1'])
    expect(retry.restrictChannels).toEqual(['in_app'])
    expect(retry.inAppOnly).toBe(true)
  })
  it('a new id on the retry sends in full and grows the marker to the union', async () => {
    const s = fakeAppSettings()
    await (await beginEmailedOccurrence(s, 'cur', 'c0', ['G1'])).record({ emailSent: true })
    const retry = await beginEmailedOccurrence(s, 'cur', 'c0', ['G1', 'G2'])
    expect(retry.restrictChannels).toBeUndefined()
    await retry.record({ emailSent: true })
    expect(parseEmailedMarker(s.get('cur.emailed_occurrence') ?? null)?.ids).toEqual(['G1', 'G2'])
  })
})

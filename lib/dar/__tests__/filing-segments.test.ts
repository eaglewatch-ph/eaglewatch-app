import { describe, it, expect } from 'vitest'
import { unmannedSegments, handoverSegments, adminDarSegments, applyUnmannedFinal, applyHandoverFinal, type UnmannedCard } from '../filing-segments'
import { persistedForm } from '@/lib/ai-grammar/filing-normalise'
import { buildDarGrammarSaved } from '../submit-core'

const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'
const card = (over: Partial<UnmannedCard> = {}): UnmannedCard => ({ postId: P1, shift: 'DS', postCode: 'P1', postName: 'Main Lobby', guardId: null, unmannedReason: 'guard did not report for duty', baseline: undefined, ...over })

describe('unmannedSegments', () => {
  it('keys the reason by post+shift, labels it for the writer, and skips manned cards', () => {
    const out = unmannedSegments([card(), card({ postId: P2, guardId: 'g1' })])
    expect(out).toEqual([{ field: 'unmanned_reason', rowKey: `${P1}:DS`, label: 'Unmanned reason · P1 Main Lobby (Day shift)', text: 'guard did not report for duty' }])
  })
  it('a reason that equals the loaded (already-submitted) one is not re-checked; a draft row is checked', () => {
    expect(unmannedSegments([card({ baseline: 'guard did not report for duty' })])).toEqual([])
    expect(unmannedSegments([card({ baseline: undefined })])).toHaveLength(1)
    expect(unmannedSegments([card({ baseline: 'an older reason' })])).toHaveLength(1)
  })
  it('keeps the reason untrimmed (the action stores it as-is)', () => {
    expect(unmannedSegments([card({ unmannedReason: '  padded reason  ' })])[0].text).toBe('  padded reason  ')
  })
})

describe('handoverSegments', () => {
  it('trims the note (the action stores note.trim()) and keys it by shift', () => {
    const out = handoverSegments({ DS: '  maayos ang shift  ', NS: '' }, null)
    expect(out).toEqual([{ field: 'handover_notes', rowKey: 'DS', label: 'Handover notes · Day shift', text: 'maayos ang shift' }])
  })
  it('with loaded notes only the changed shift is sent', () => {
    const out = handoverSegments({ DS: 'same note', NS: 'new night note' }, { DS: ' same note ', NS: 'old' })
    expect(out.map((s) => s.rowKey)).toEqual(['NS'])
  })
})

describe('adminDarSegments', () => {
  const row = (over: Record<string, unknown> = {}) => ({ post_id: P1, shift: 'DS' as const, post_code: 'P1', post_name: 'Main Lobby', guard_id: null, unmanned_reason: 'guard did not report', draft_or_submitted: 'draft' as const, ...over })
  it('a DAR that was never submitted sends every non-empty reason and note (a draft is not loaded text)', () => {
    const out = adminDarSegments({ rows: [row()], loadedRows: [row()], handover: [{ shift: 'DS', notes: 'all ok here' }], loadedHandover: [{ shift: 'DS', notes: 'all ok here' }] })
    expect(out.map((s) => `${s.field}${s.rowKey ? ':' + s.rowKey : ''}`)).toEqual([`unmanned_reason:${P1}:DS`, 'handover_notes:DS'])
  })
  it('a resubmit sends only what changed since it was loaded', () => {
    const loaded = row({ draft_or_submitted: 'submitted' })
    const out = adminDarSegments({
      rows: [{ ...loaded }, row({ post_id: P2, draft_or_submitted: 'submitted', unmanned_reason: 'brand new reason' })],
      loadedRows: [loaded, row({ post_id: P2, draft_or_submitted: 'submitted', unmanned_reason: 'an older reason' })],
      handover: [{ shift: 'DS', notes: 'all ok here' }, { shift: 'NS', notes: 'night changed' }],
      loadedHandover: [{ shift: 'DS', notes: 'all ok here' }, { shift: 'NS', notes: 'night old' }],
    })
    expect(out.map((s) => s.rowKey)).toEqual([`${P2}:DS`, 'NS'])
  })
  it('a manned row never contributes a reason', () => {
    expect(adminDarSegments({ rows: [row({ guard_id: 'g1' })], loadedRows: [row({ guard_id: 'g1' })], handover: [], loadedHandover: [] })).toEqual([])
  })
})

describe('apply*Final', () => {
  const changes = [
    { key: `unmanned_reason:${P1}:DS`, field: 'unmanned_reason', rowKey: `${P1}:DS`, original: 'x', final: 'The guard did not report.' },
    { key: 'handover_notes:NS', field: 'handover_notes', rowKey: 'NS', original: 'y', final: 'Night shift went well.' },
  ]
  it('replaces only the matching row / shift and never mutates the input', () => {
    const rows = [{ post_id: P1, shift: 'DS' as const, unmanned_reason: 'x' }, { post_id: P1, shift: 'NS' as const, unmanned_reason: 'x' }]
    const out = applyUnmannedFinal(rows, changes)
    expect(out.map((r) => r.unmanned_reason)).toEqual(['The guard did not report.', 'x'])
    expect(rows[0].unmanned_reason).toBe('x')
    const ho = [{ shift: 'DS' as const, notes: 'a' }, { shift: 'NS' as const, notes: 'y' }]
    expect(applyHandoverFinal(ho, changes).map((h) => h.notes)).toEqual(['a', 'Night shift went well.'])
  })
})

describe('parity with what submitDAR records (buildDarGrammarSaved)', () => {
  it.each(['  padded reason  ', 'plain', 'line one\nline two '])('unmanned (as-is) and handover (trimmed) agree with persistedForm for %j', (raw) => {
    const saved = buildDarGrammarSaved(
      [{ post_id: P1, shift: 'DS', guard_id: null, status_code: 'absent', time_in: null, time_out: null, unmanned_reason: raw, photo_urls: [], notes: null }],
      [{ shift: 'DS', notes: raw }],
      [{ post_id: P1, shift: 'DS' }],
    )
    expect(saved[`unmanned_reason:${P1}:DS`]).toBe(persistedForm('unmanned_reason', raw))
    expect(saved['handover_notes:DS']).toBe(persistedForm('handover_notes', raw))
  })
})

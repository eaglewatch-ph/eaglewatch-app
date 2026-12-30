// lib/post-proposals/validate.test.ts
import { describe, it, expect } from 'vitest'
import { validateProposal } from './validate'
import { WEEKDAYS, type LivePost, type ProposalItem } from './types'

const live = (o: Partial<LivePost>): LivePost => ({
  id: 'p1', post_code: 'P1', post_name: 'Lobby', display_order: 10, shift_filter: 'DS', command_role: null,
  days_active: [...WEEKDAYS], post_type: 'permanent',
  is_active: true, updated_at: 't', area_id: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null, ...o,
})
const item = (o: Partial<ProposalItem>): ProposalItem => ({
  clientKey: 'k', op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
  post_code: 'X', post_name: 'X', shift_filter: 'DS', command_role: null,
  days_active: ['monday'], post_type: 'permanent', area_id: null, area_name: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null, ...o,
})

function messagesFor(issues: ReturnType<typeof validateProposal>, field: string) {
  return issues.filter(i => i.field === field)
}

describe('validateProposal', () => {
  it('flags a duplicate post_code across the after-apply table plus creates, case-insensitively and trimmed', () => {
    const issues = validateProposal(
      [live({ id: 'p1', post_code: 'DS-01' })],
      [item({ clientKey: 'new', op: 'create', post_code: ' ds-01 ' })],
    )
    expect(messagesFor(issues, 'post_code')).toHaveLength(1)
    expect(messagesFor(issues, 'post_code')[0].clientKey).toBe('new')
  })

  // The database's unique code rule counts deactivated posts, so without this the request is only refused at approval.
  it('flags a new or changed code held by a deactivated post or by one this request deactivates, not a post keeping its own', () => {
    const issues = validateProposal(
      [
        live({ id: 'off', post_code: 'DS-3', is_active: false }),
        live({ id: 'leaving', post_code: 'DS-4' }),
        live({ id: 'kept', post_code: 'DS-5' }),
      ],
      [
        item({ clientKey: 'new', post_code: ' ds-3 ' }),
        item({ clientKey: 'leaving', op: 'deactivate', post_id: 'leaving', post_code: 'DS-4', note: 'closed' }),
        item({ clientKey: 'kept', op: 'update', post_id: 'kept', post_code: 'DS-4' }),
        item({ clientKey: 'same', op: 'create', post_code: 'DS-6' }),
      ],
    )
    expect(messagesFor(issues, 'post_code').map(i => i.clientKey)).toEqual(['new', 'kept'])
    expect(messagesFor(issues, 'post_code')[0].message).toBe('Code "ds-3" belongs to a deactivated post at this site. Use another code.')
  })

  // Catches: a change (a command role included) to a deactivated post passing the check and reaching approval.
  it('flags an update of a deactivated post and names Reactivate, not the same update of an active one', () => {
    const update = [item({ clientKey: 'off', op: 'update', post_id: 'off', post_code: 'DS-3' })]
    expect(validateProposal([live({ id: 'off', post_code: 'DS-3', is_active: false })], update).map(i => [i.clientKey, i.message]))
      .toEqual([[null, 'Post DS-3 is deactivated. Use Reactivate to bring it back, then send the request again.']])
    expect(validateProposal([live({ id: 'off', post_code: 'DS-3' })], update)).toEqual([])
  })

  // Catches: a saved deactivation of a post deactivated elsewhere passing the check, then refused at approval with no row to fix.
  it('flags a deactivation of an already deactivated post once, with how to clear it, not one of an active post', () => {
    const deactivate = [item({ clientKey: 'off', op: 'deactivate', post_id: 'off', post_code: 'DS-3' })] // no reason: that has no row either
    expect(validateProposal([live({ id: 'off', post_code: 'DS-3', is_active: false })], deactivate).map(i => [i.clientKey, i.message]))
      .toEqual([[null, 'Post DS-3 is already deactivated. To clear the old change, use Reactivate under Deactivated posts, then Undo on its row.']])
    expect(validateProposal([live({ id: 'off', post_code: 'DS-3' })], [{ ...deactivate[0], note: 'closed' }])).toEqual([])
  })

  it('does not flag two distinct codes', () => {
    const issues = validateProposal(
      [live({ id: 'p1', post_code: 'DS-01' })],
      [item({ clientKey: 'new', op: 'create', post_code: 'DS-02' })],
    )
    expect(messagesFor(issues, 'post_code')).toHaveLength(0)
  })

  it('flags an explicit blank post_code / post_name on a create item', () => {
    const issues = validateProposal([], [item({ clientKey: 'c1', op: 'create', post_code: '  ', post_name: '' })])
    expect(messagesFor(issues, 'post_code')).toHaveLength(1)
    expect(messagesFor(issues, 'post_name')).toHaveLength(1)
  })

  it('flags an explicit blank post_code on an update item', () => {
    const issues = validateProposal(
      [live({ id: 'p1' })],
      [item({ clientKey: 'u1', op: 'update', post_id: 'p1', post_code: '   ' })],
    )
    expect(messagesFor(issues, 'post_code')).toHaveLength(1)
  })

  // Deviation #1 nullability decision: null on an update item's post_code
  // means "unchanged" (legitimate) — must NOT be flagged. A create item has
  // no live post to fall back to, so null there IS flagged, same as blank.
  it('does not flag a null post_code/post_name/days_active on an update item (means unchanged)', () => {
    const issues = validateProposal(
      [live({ id: 'p1' })],
      [item({
        clientKey: 'u1', op: 'update', post_id: 'p1',
        post_code: null as never, post_name: null as never, days_active: null as never,
      })],
    )
    expect(messagesFor(issues, 'post_code')).toHaveLength(0)
    expect(messagesFor(issues, 'post_name')).toHaveLength(0)
    expect(messagesFor(issues, 'days_active')).toHaveLength(0)
  })

  it('flags a null post_code on a create item (no live fallback to lean on)', () => {
    const issues = validateProposal([], [item({ clientKey: 'c1', op: 'create', post_code: null as never })])
    expect(messagesFor(issues, 'post_code')).toHaveLength(1)
  })

  it('flags an empty days_active array', () => {
    const issues = validateProposal([], [item({ clientKey: 'c1', op: 'create', days_active: [] })])
    expect(messagesFor(issues, 'days_active')).toHaveLength(1)
  })

  it('flags a days_active value outside WEEKDAYS', () => {
    const issues = validateProposal([], [item({ clientKey: 'c1', op: 'create', days_active: ['funday'] as never })])
    expect(messagesFor(issues, 'days_active')).toHaveLength(1)
  })

  it('flags more than one Detachment Commander (dc) in the after-table', () => {
    const issues = validateProposal(
      [
        live({ id: 'p1', command_role: 'dc', post_type: 'permanent', shift_filter: 'DS' }),
      ],
      [item({ clientKey: 'c1', op: 'create', post_code: 'DC-2', command_role: 'dc', post_type: 'permanent', shift_filter: 'DS' })],
    )
    expect(issues.some(i => i.field === 'command_role' && i.message.includes('Detachment Commander'))).toBe(true)
  })

  it('flags more than one Assistant Detachment Commander (adc) in the after-table', () => {
    const issues = validateProposal(
      [live({ id: 'p1', command_role: 'adc', post_type: 'permanent', shift_filter: 'NS' })],
      [item({ clientKey: 'c1', op: 'create', post_code: 'ADC-2', command_role: 'adc', post_type: 'permanent', shift_filter: 'NS' })],
    )
    expect(issues.some(i => i.field === 'command_role' && i.message.includes('Assistant Detachment Commander'))).toBe(true)
  })

  it('does not flag exactly one dc + one adc, each correctly shift/type', () => {
    const issues = validateProposal(
      [],
      [
        item({ clientKey: 'dc', op: 'create', post_code: 'DC-1', command_role: 'dc', post_type: 'permanent', shift_filter: 'DS' }),
        item({ clientKey: 'adc', op: 'create', post_code: 'ADC-1', command_role: 'adc', post_type: 'permanent', shift_filter: 'NS' }),
      ],
    )
    expect(issues.filter(i => i.field === 'command_role')).toHaveLength(0)
  })

  it('requires the dc post to be permanent + DS', () => {
    const issues = validateProposal(
      [],
      [item({ clientKey: 'dc', op: 'create', post_code: 'DC-1', command_role: 'dc', post_type: 'temporary', shift_filter: 'NS' })],
    )
    expect(issues.some(i => i.field === 'command_role' && i.message.includes('day-shift'))).toBe(true)
  })

  it('requires the adc post to be permanent + NS', () => {
    const issues = validateProposal(
      [],
      [item({ clientKey: 'adc', op: 'create', post_code: 'ADC-1', command_role: 'adc', post_type: 'temporary', shift_filter: 'DS' })],
    )
    expect(issues.some(i => i.field === 'command_role' && i.message.includes('night-shift'))).toBe(true)
  })

  it('flags an update whose post_id is not in the live set', () => {
    const issues = validateProposal([], [item({ clientKey: 'u1', op: 'update', post_id: 'ghost' })])
    expect(messagesFor(issues, 'post_id')).toHaveLength(1)
  })

  it('flags a deactivate whose post_id is not in the live set', () => {
    const issues = validateProposal([], [item({ clientKey: 'd1', op: 'deactivate', post_id: 'ghost', note: 'closed' })])
    expect(messagesFor(issues, 'post_id')).toHaveLength(1)
  })

  it('flags a deactivate with a blank/whitespace-only note', () => {
    const issues = validateProposal([live({ id: 'p1' })], [item({ clientKey: 'd1', op: 'deactivate', post_id: 'p1', note: '   ' })])
    expect(messagesFor(issues, 'note')).toHaveLength(1)
  })

  it('does not flag a deactivate with a real note', () => {
    const issues = validateProposal([live({ id: 'p1' })], [item({ clientKey: 'd1', op: 'deactivate', post_id: 'p1', note: 'closing this post' })])
    expect(messagesFor(issues, 'note')).toHaveLength(0)
  })

  it('flags ds_start without ds_end', () => {
    const issues = validateProposal([], [item({ clientKey: 'c1', op: 'create', ds_start: '07:00:00', ds_end: null })])
    expect(messagesFor(issues, 'ds_start')).toHaveLength(1)
  })

  it('flags ds_end without ds_start', () => {
    const issues = validateProposal([], [item({ clientKey: 'c1', op: 'create', ds_start: null, ds_end: '19:00:00' })])
    expect(messagesFor(issues, 'ds_start')).toHaveLength(1)
  })

  it('flags ns_start without ns_end', () => {
    const issues = validateProposal([], [item({ clientKey: 'c1', op: 'create', ns_start: '19:00:00', ns_end: null })])
    expect(messagesFor(issues, 'ns_start')).toHaveLength(1)
  })

  it('flags ns_end without ns_start', () => {
    const issues = validateProposal([], [item({ clientKey: 'c1', op: 'create', ns_start: null, ns_end: '07:00:00' })])
    expect(messagesFor(issues, 'ns_start')).toHaveLength(1)
  })

  it('does not flag a fully filled or fully blank time pair', () => {
    const issues = validateProposal([], [item({
      clientKey: 'c1', op: 'create', ds_start: '07:00:00', ds_end: '19:00:00', ns_start: null, ns_end: null,
    })])
    expect(messagesFor(issues, 'ds_start')).toHaveLength(0)
    expect(messagesFor(issues, 'ns_start')).toHaveLength(0)
  })

  // A TEMPORARY post created or updated by a proposal must carry every
  // scheduling field explicitly — same rule the Add-post forms and
  // createDetachmentPost enforce (lib/detachment-posts/validate-fields.ts).
  // The approve RPC (apply_post_proposal) writes ds_start/ds_end/ns_start/
  // ns_end straight from the item with no server-side default, so a proposal
  // item creating a temporary post with both hour fields null approves
  // straight into an unusable row.
  it('flags a create item that ends up temporary with both hour fields null', () => {
    const issues = validateProposal([], [item({
      clientKey: 'c1', op: 'create', post_type: 'temporary', shift_filter: 'DS',
      ds_start: null, ds_end: null,
    })])
    expect(issues.some(i => i.clientKey === 'c1' && /hour|DS|NS|shift|day/i.test(i.message))).toBe(true)
  })

  it('flags an update item that turns an existing post temporary with no shift chosen', () => {
    const issues = validateProposal(
      [live({ id: 'p1', post_type: 'permanent', shift_filter: 'DS' })],
      [item({ clientKey: 'u1', op: 'update', post_id: 'p1', post_type: 'temporary', shift_filter: null as never })],
    )
    expect(issues.some(i => i.clientKey === 'u1')).toBe(true)
  })

  it('does not flag a fully-specified temporary create item', () => {
    const issues = validateProposal([], [item({
      clientKey: 'c1', op: 'create', post_type: 'temporary', shift_filter: 'DS',
      days_active: ['monday'], ds_start: '06:00', ds_end: '18:00',
    })])
    expect(issues.filter(i => i.clientKey === 'c1')).toHaveLength(0)
  })

  it('does not flag an untouched live temporary post nobody proposed changes to', () => {
    const issues = validateProposal(
      [live({ id: 'p1', post_type: 'temporary', shift_filter: 'DS', ds_start: null, ds_end: null })],
      [item({ clientKey: 'other', op: 'create', post_code: 'X2' })],
    )
    expect(issues.some(i => i.clientKey === null && /hour/i.test(i.message))).toBe(false)
  })
})

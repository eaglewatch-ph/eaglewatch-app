import { describe, expect, it } from 'vitest'
import {
  RECLASSIFY_FAILED_MESSAGE, RECLASSIFY_RETRY_MESSAGE, RECLASSIFY_UNCONFIRMED_MESSAGE,
  RECLASSIFY_RPC_ARG_KEYS, isReclassifyUncertain, reclassifyErrorToken,
  currentSlotsText, directionFor, mapReclassifyError, parseDirectionFilter, planDemotion, planPromotion, planReclassification,
  reasonRequired, reclassifyDirectionLabel, roleTargetOptions, skipReasonText, slotsRemovedText, terminalBlocksTarget, validTargets,
} from './reclassify-pure'

describe('planReclassification', () => {
  const cases: Array<[string, string, string]> = [
    ['guard', 'sa', 'promote'], ['guard', 'supervisor', 'promote'],
    ['sa', 'guard', 'demote'], ['supervisor', 'guard', 'demote'],
    ['sa', 'supervisor', 'lateral'], ['supervisor', 'sa', 'lateral'],
  ]
  it.each(cases)('%s → %s is a %s', (from, to, direction) => {
    expect(planReclassification(from, to)).toEqual({ ok: true, toType: to, direction })
  })

  it('refuses office records, unknown types and no-ops', () => {
    expect(planReclassification('office', 'guard').ok).toBe(false)
    expect(planReclassification('guard', 'office').ok).toBe(false)
    expect(planReclassification('guard', 'guard').ok).toBe(false)
    expect(planReclassification('bogus', 'guard').ok).toBe(false)
  })

  it('lists only valid targets', () => {
    expect(validTargets('guard')).toEqual(['supervisor', 'sa'])
    expect(validTargets('sa')).toEqual(['guard', 'supervisor'])
    expect(validTargets('office')).toEqual([])
  })

  it('keeps the legacy promote/demote planners consistent', () => {
    expect(planPromotion('guard', 'sa')).toEqual({ ok: true, toType: 'sa', direction: 'promote' })
    expect(planPromotion('sa', 'supervisor').ok).toBe(false)
    expect(planDemotion('supervisor')).toEqual({ ok: true, toType: 'guard', direction: 'demote' })
    expect(planDemotion('guard').ok).toBe(false)
    expect(directionFor('supervisor', 'sa')).toBe('lateral')
  })

  it('requires a reason for demote and lateral only', () => {
    expect(reasonRequired('promote')).toBe(false)
    expect(reasonRequired('demote')).toBe(true)
    expect(reasonRequired('lateral')).toBe(true)
  })
})

describe('terminalBlocksTarget', () => {
  it('blocks promote and lateral for a permanent-out status, never demote', () => {
    expect(terminalBlocksTarget('resigned', 'promote')).toBe(true)
    expect(terminalBlocksTarget('deceased', 'lateral')).toBe(true)
    expect(terminalBlocksTarget('resigned', 'demote')).toBe(false)
    expect(terminalBlocksTarget('on_duty', 'promote')).toBe(false)
  })
})

describe('history labels', () => {
  it('labels lateral and falls back for unknown directions', () => {
    expect(reclassifyDirectionLabel('promote')).toBe('Promoted')
    expect(reclassifyDirectionLabel('demote')).toBe('Demoted')
    expect(reclassifyDirectionLabel('lateral')).toBe('Changed role')
    expect(reclassifyDirectionLabel('whatever')).toBe('Changed role')
  })
  it('parses the URL direction filter including lateral', () => {
    expect(parseDirectionFilter('lateral')).toBe('lateral')
    expect(parseDirectionFilter('promote')).toBe('promote')
    expect(parseDirectionFilter('nope')).toBeUndefined()
    expect(parseDirectionFilter(undefined)).toBeUndefined()
  })
})

describe('mapReclassifyError', () => {
  const tokens = [
    'not_found', 'stale', 'unsupported', 'terminal_status', 'detachment_not_found', 'detachment_terminated',
    'slot_title_required', 'slot_title_invalid', 'slot_not_allowed', 'sa_conflict', 'update_failed',
  ]
  it.each(tokens)('maps reclassify_%s to fixed text that never echoes the exception', (token) => {
    const text = mapReclassifyError({ code: 'P0001', message: `reclassify_${token}: secret-detail 123` })
    expect(text).not.toContain('secret-detail')
    expect(text).not.toContain('reclassify_')
    expect(text.length).toBeGreaterThan(10)
  })
  it('gives each token its own text (except update_failed, which is a retry)', () => {
    const texts = new Set(tokens.map((t) => mapReclassifyError({ code: 'P0001', message: `reclassify_${t}: x` })))
    expect(texts.size).toBe(tokens.length - 0)
  })
  it('maps a deadlock, serialization failure, lock timeout and renumber error to the retry text', () => {
    expect(mapReclassifyError({ code: '40P01', message: 'deadlock detected' })).toBe(RECLASSIFY_RETRY_MESSAGE)
    expect(mapReclassifyError({ code: '40001', message: 'could not serialize' })).toBe(RECLASSIFY_RETRY_MESSAGE)
    expect(mapReclassifyError({ code: '55P03', message: 'lock timeout' })).toBe(RECLASSIFY_RETRY_MESSAGE)
    expect(mapReclassifyError({ code: 'P0001', message: 'store group renumber failed' })).toBe(RECLASSIFY_RETRY_MESSAGE)
  })
  it('falls back to fixed text for anything else', () => {
    expect(mapReclassifyError({ code: '42501', message: 'permission denied for table x' })).toBe(RECLASSIFY_FAILED_MESSAGE)
    expect(mapReclassifyError(null)).toBe(RECLASSIFY_FAILED_MESSAGE)
  })
  it('maps a code-less or status-0 error (the connection dropped, the change may have committed) to the unconfirmed text, never "nothing was changed"', () => {
    expect(mapReclassifyError({ code: '', message: 'TypeError: fetch failed' })).toBe(RECLASSIFY_UNCONFIRMED_MESSAGE)
    expect(mapReclassifyError({ message: 'TypeError: fetch failed' })).toBe(RECLASSIFY_UNCONFIRMED_MESSAGE)
    expect(mapReclassifyError({ code: '', message: 'TypeError: fetch failed' }, 0)).toBe(RECLASSIFY_UNCONFIRMED_MESSAGE)
    expect(mapReclassifyError({ code: '42501', message: 'x' }, 0)).toBe(RECLASSIFY_UNCONFIRMED_MESSAGE)
    expect(mapReclassifyError({ code: '08006', message: 'connection failure' }, 500)).toBe(RECLASSIFY_UNCONFIRMED_MESSAGE)
    expect(mapReclassifyError({ code: 'PGRST002', message: 'schema cache' }, 503)).toBe(RECLASSIFY_UNCONFIRMED_MESSAGE)
  })
  it('a real SQLSTATE on a real response keeps its definite text', () => {
    expect(mapReclassifyError({ code: '42501', message: 'x' }, 403)).toBe(RECLASSIFY_FAILED_MESSAGE)
    expect(mapReclassifyError({ code: 'P0001', message: 'reclassify_stale: x' }, 400)).toMatch(/changed since you opened/)
  })
})

describe('reclassify_bad_audit (the RPC refused p_audit before changing anything)', () => {
  const err = { code: 'P0001', message: 'reclassify_bad_audit' }
  it('maps to the generic definite failed text, never the unconfirmed text', () => {
    expect(mapReclassifyError(err, 400)).toBe(RECLASSIFY_FAILED_MESSAGE)
    expect(mapReclassifyError(err, 400)).not.toBe(RECLASSIFY_UNCONFIRMED_MESSAGE)
  })
  it('is not uncertain: a real SQLSTATE on a real response proves nothing was written', () => {
    expect(isReclassifyUncertain(err, 400)).toBe(false)
  })
})

describe('reclassifyErrorToken', () => {
  it('returns the fixed token for a known refusal and null for anything else (never free text)', () => {
    expect(reclassifyErrorToken({ message: 'reclassify_bad_audit' })).toBe('reclassify_bad_audit')
    expect(reclassifyErrorToken({ message: 'reclassify_stale: row 123 secret' })).toBe('reclassify_stale')
    expect(reclassifyErrorToken({ message: 'reclassify_surprise: Maria Santos' })).toBeNull()
    expect(reclassifyErrorToken({ message: 'TypeError: fetch failed' })).toBeNull()
    expect(reclassifyErrorToken({ message: 'reclassify_constructor' })).toBeNull()
    expect(reclassifyErrorToken(null)).toBeNull()
  })
})

describe('RECLASSIFY_RPC_ARG_KEYS', () => {
  it('lists the ten argument names of the audit-writing overload, unique and p_audit last', () => {
    expect(RECLASSIFY_RPC_ARG_KEYS).toHaveLength(10)
    expect(new Set(RECLASSIFY_RPC_ARG_KEYS).size).toBe(10)
    expect(RECLASSIFY_RPC_ARG_KEYS.at(-1)).toBe('p_audit')
  })
})

describe('skipReasonText', () => {
  it('has plain text for every reason and a safe fallback', () => {
    for (const r of [
      'not_linked_to_employee', 'linked_to_other_employee', 'no_profile', 'account_deactivated',
      'protected_account', 'system_account', 'no_users_permission',
    ]) expect(skipReasonText(r)).not.toBe('was not changed')
    expect(skipReasonText('zzz')).toBe('was not changed')
  })
})

describe('roleTargetOptions', () => {
  it('lists valid targets with their direction', () => {
    expect(roleTargetOptions('guard', 'on_duty').map((o) => [o.type, o.direction, o.disabledReason])).toEqual([
      ['supervisor', 'promote', undefined], ['sa', 'promote', undefined],
    ])
  })
  it('disables promote and lateral for a separated employee, keeps demote', () => {
    const sa = roleTargetOptions('sa', 'resigned')
    expect(sa.find((o) => o.type === 'guard')?.disabledReason).toBeUndefined()
    expect(sa.find((o) => o.type === 'supervisor')?.disabledReason).toMatch(/separated/)
    expect(roleTargetOptions('guard', 'deceased').every((o) => !!o.disabledReason)).toBe(true)
  })
  it('offers nothing for an office record', () => {
    expect(roleTargetOptions('office', 'on_duty')).toEqual([])
  })
})

describe('slot-removal wording shared by Change role and Promote', () => {
  it('lists the slots, naming a detachment-less one and the title when there is one', () => {
    expect(currentSlotsText([])).toBe('')
    expect(currentSlotsText([
      { detachment_name: 'Store A', position: 'Safety Marshal' }, { detachment_name: null, position: null },
    ])).toBe('Currently: Store A (Safety Marshal); a detachment.')
  })
  it('pluralises the removed count', () => {
    expect(slotsRemovedText(1)).toBe('Removed from 1 detachment slot.')
    expect(slotsRemovedText(0)).toBe('Removed from 0 detachment slots.')
    expect(slotsRemovedText(3)).toBe('Removed from 3 detachment slots.')
  })
})

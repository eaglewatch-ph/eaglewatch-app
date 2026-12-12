import { describe, it, expect } from 'vitest'
import {
  normalizePhone, slotPhoneOf, nameAgreement, isLinkableStatus, hasNameSignal,
  buildCandidates, tierOf, preparePool, NAME_AGREE_THRESHOLD,
  type PoolEmployee, type SlotInput, type SlotContext,
} from '@/lib/slot-linking/match-pure'

const emp = (over: Partial<PoolEmployee>): PoolEmployee => ({
  id: 'e1', full_name: 'Ditile, Vosevo Q.', guard_code: '17278',
  contact_number: '09000007100', status: 'on_duty', detachment_id: null, ...over,
})
const slot = (over: Partial<SlotInput>): SlotInput => ({
  guardName: 'Ditile, Vosevo', guardPhone: '09000007100', detachmentId: 'd1', ...over,
})
const noDuty = new Map<string, number>()

describe('normalizePhone', () => {
  it('last 10 digits, punctuation stripped', () => {
    expect(normalizePhone('+639000009396')).toBe('9000009396')
    expect(normalizePhone('09000007100')).toBe('9000007100')
    expect(normalizePhone('900.000.1785')).toBe('9000001785')
  })
  it('null when under 10 digits or empty', () => {
    expect(normalizePhone('917633962')).toBeNull()
    expect(normalizePhone('')).toBeNull()
    expect(normalizePhone(null)).toBeNull()
  })
})

describe('slotPhoneOf', () => {
  it('prefers guard_phone', () => {
    expect(slotPhoneOf(slot({}))).toBe('9000007100')
  })
  it('falls back to a phone typed into the NAME field (9 real rows)', () => {
    expect(slotPhoneOf(slot({ guardName: '09000000196', guardPhone: null }))).toBe('9000000196')
  })
  it('a real name is not a phone', () => {
    expect(slotPhoneOf(slot({ guardPhone: null }))).toBeNull()
  })
})

describe('nameAgreement — real formats from the 97 rows', () => {
  it('canonical "Last, First" vs "Last, First M." → high', () => {
    expect(nameAgreement('Ditile, Vosevo', 'Ditile, Vosevo Q.')).toBeGreaterThanOrEqual(NAME_AGREE_THRESHOLD)
  })
  it('surname-first no comma: "Dinono Guguce" vs "Dinono, Guguce G. Jr."', () => {
    expect(nameAgreement('Dinono Guguce', 'Dinono, Guguce G. Jr.')).toBeGreaterThanOrEqual(NAME_AGREE_THRESHOLD)
  })
  it('given-first no comma: "Kamigu D. Voceno" vs "Voceno, Kamigu D."', () => {
    expect(nameAgreement('Kamigu D. Voceno', 'Voceno, Kamigu D.')).toBeGreaterThanOrEqual(NAME_AGREE_THRESHOLD)
  })
  it('accent-insensitive: "Yatina Tizuya" vs "Yatiña, Tizuya S."', () => {
    expect(nameAgreement('Yatina Tizuya', 'Yatiña, Tizuya S.')).toBeGreaterThanOrEqual(NAME_AGREE_THRESHOLD)
  })
  it('LG prefix + hyphen: "LG Zubafo Nodi An" vs "Zubafo, Nodi-an S."', () => {
    expect(nameAgreement('LG Zubafo Nodi An', 'Zubafo, Nodi-an S.')).toBeGreaterThanOrEqual(NAME_AGREE_THRESHOLD)
  })
  it('surname typo + suffix placement: "Karaid Jr., Kavo Vadiko" vs "Karadi, Kavo V. Jr."', () => {
    expect(nameAgreement('Karaid Jr., Kavo Vadiko', 'Karadi, Kavo V. Jr.')).toBeGreaterThanOrEqual(NAME_AGREE_THRESHOLD)
  })
  it('different people, same surname: "Vocele Edwin" vs "Vocele, Milece" → below threshold', () => {
    expect(nameAgreement('Vocele Edwin', 'Vocele, Milece')).toBeLessThan(NAME_AGREE_THRESHOLD)
  })
  it('unrelated names → ~0: "Mendiko, Arjen" vs "Foyace, Kakaba G."', () => {
    expect(nameAgreement('Mendiko, Arjen', 'Foyace, Kakaba G.')).toBeLessThan(0.3)
  })
  it('PINNED: conflicting suffix, same phone — "Cruz, Juan Jr." vs "Cruz, Juan Sr." → below threshold', () => {
    expect(nameAgreement('Cruz, Juan Jr.', 'Cruz, Juan Sr.')).toBeLessThan(NAME_AGREE_THRESHOLD)
  })
  it('same suffix on both sides is unaffected: "Cruz, Juan Jr." vs "Cruz, Juan Jr." → high', () => {
    expect(nameAgreement('Cruz, Juan Jr.', 'Cruz, Juan Jr.')).toBeGreaterThanOrEqual(NAME_AGREE_THRESHOLD)
  })
  it('exhaustive given-name matching, not order-dependent greedy: "Cruz, J John" vs "Cruz, John James"', () => {
    expect(nameAgreement('Cruz, J John', 'Cruz, John James')).toBeGreaterThanOrEqual(NAME_AGREE_THRESHOLD)
  })
})

describe('isLinkableStatus', () => {
  it('the 5 terminal statuses are not linkable', () => {
    for (const s of ['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']) {
      expect(isLinkableStatus(s)).toBe(false)
    }
  })
  it('active-ish statuses are linkable', () => {
    for (const s of ['on_duty', 'on_sick_leave', 'reserve', 'awol_unverified']) {
      expect(isLinkableStatus(s)).toBe(true)
    }
  })
})

describe('buildCandidates + tierOf', () => {
  it('phone + name agree + active → strong', () => {
    const cands = buildCandidates(slot({}), preparePool([emp({})]), noDuty)
    expect(cands[0].evidence.phoneMatch).toBe(true)
    expect(cands[0].linkable).toBe(true)
    expect(tierOf(cands)).toBe('strong')
  })
  it('PINNED: phone reuse (Mendiko→Foyace) is NEVER strong', () => {
    const cands = buildCandidates(
      slot({ guardName: 'Mendiko, Arjen', guardPhone: '9000004876' }),
      preparePool([emp({ full_name: 'Foyace, Kakaba G.', contact_number: '9000004876', status: 'resigned' })]),
      noDuty,
    )
    expect(tierOf(cands)).not.toBe('strong')
  })
  it('terminal-status match is evidence but not linkable, and never strong', () => {
    const cands = buildCandidates(slot({}), preparePool([emp({ status: 'resigned' })]), noDuty)
    expect(cands[0].linkable).toBe(false)
    expect(tierOf(cands)).not.toBe('strong')
  })
  it('name-only match → suggested', () => {
    const cands = buildCandidates(slot({ guardPhone: null }), preparePool([emp({ contact_number: null })]), noDuty)
    expect(tierOf(cands)).toBe('suggested')
  })
  it('no plausible candidate → none', () => {
    const cands = buildCandidates(
      slot({ guardName: 'Kacegu, Fomidi', guardPhone: null }),
      preparePool([emp({})]), noDuty,
    )
    expect(tierOf(cands)).toBe('none')
  })
  it('duty evidence flows through', () => {
    const duty = new Map([['e1:d1', 42]])
    const cands = buildCandidates(slot({}), preparePool([emp({})]), duty)
    expect(cands[0].evidence.dutyDaysInScope).toBe(42)
  })
  it('assigned-here flows through and boosts score', () => {
    const away = buildCandidates(slot({ guardPhone: null }), preparePool([emp({ contact_number: null })]), noDuty)
    const here = buildCandidates(slot({ guardPhone: null }), preparePool([emp({ contact_number: null, detachment_id: 'd1' })]), noDuty)
    expect(here[0].evidence.assignedInScope).toBe(true)
    expect(here[0].score).toBeGreaterThan(away[0].score)
  })
  it('PINNED: "Cruz, Juan Jr." vs "Cruz, Juan Sr." with matching phone → NOT strong', () => {
    const cands = buildCandidates(
      slot({ guardName: 'Cruz, Juan Jr.', guardPhone: '9000007100' }),
      preparePool([emp({ full_name: 'Cruz, Juan Sr.' })]),
      noDuty,
    )
    expect(tierOf(cands)).not.toBe('strong')
  })
  it('PINNED: "Cruz, Juan Jr." vs "Cruz, Juan Jr." with matching phone → strong', () => {
    const cands = buildCandidates(
      slot({ guardName: 'Cruz, Juan Jr.', guardPhone: '9000007100' }),
      preparePool([emp({ full_name: 'Cruz, Juan Jr.' })]),
      noDuty,
    )
    expect(tierOf(cands)).toBe('strong')
  })
})

describe('hasNameSignal', () => {
  it('a real name has signal', () => {
    expect(hasNameSignal('Pulera, Voseya M.')).toBe(true)
  })
  it('a phone typed into the name field has none (14 of 17 live reliever rows)', () => {
    expect(hasNameSignal('9000003182')).toBe(false)
    expect(hasNameSignal('09000000196')).toBe(false)
  })
  it('blank/null have none', () => {
    expect(hasNameSignal('')).toBe(false)
    expect(hasNameSignal('  ')).toBe(false)
    expect(hasNameSignal(null)).toBe(false)
  })
})

// Group Reliever rows (slot 5): one reliever covers a whole store group, so
// evidence must span the group's branches, and most rows carry only a phone.
describe('reliever context (SlotContext)', () => {
  const ctx = (over: Partial<SlotContext>): SlotContext => ({
    scopeDetachmentIds: ['d1'],
    linkedRelieverIds: new Set(),
    linkedSamePhoneIds: new Set(),
    phoneSuspect: false,
    ...over,
  })
  const phoneOnly = (phone: string): SlotInput => ({ guardName: null, guardPhone: phone, detachmentId: 'd1' })

  it('assignment at a sibling branch of the group counts as in-scope', () => {
    const cands = buildCandidates(
      slot({ guardPhone: null }),
      preparePool([emp({ contact_number: null, detachment_id: 'd2' })]),
      noDuty,
      ctx({ scopeDetachmentIds: ['d1', 'd2'] }),
    )
    expect(cands[0].evidence.assignedInScope).toBe(true)
  })

  it('duty days sum across the group branches', () => {
    const duty = new Map([['e1:d1', 3], ['e1:d2', 4]])
    const cands = buildCandidates(slot({}), preparePool([emp({})]), duty, ctx({ scopeDetachmentIds: ['d1', 'd2'] }))
    expect(cands[0].evidence.dutyDaysInScope).toBe(7)
  })

  it('phone-only row, unique phone match, assigned in the group → strong (live: Jalman @ McDo Store 150)', () => {
    const cands = buildCandidates(
      phoneOnly('09000004342'),
      preparePool([emp({ contact_number: '09000004342', detachment_id: 'd1' })]),
      noDuty, ctx({}),
    )
    expect(cands[0].evidence.phoneUnique).toBe(true)
    expect(tierOf(cands, { hasNameSignal: false })).toBe('strong')
  })

  it('phone-only row, unique match already linked as this group\'s reliever → strong (live: Pulera @ Sindalan)', () => {
    const cands = buildCandidates(
      phoneOnly('09000005631'),
      preparePool([emp({ contact_number: '09000005631', detachment_id: null })]),
      noDuty, ctx({ linkedRelieverIds: new Set(['e1']) }),
    )
    expect(cands[0].evidence.linkedRelieverInGroup).toBe(true)
    expect(tierOf(cands, { hasNameSignal: false })).toBe('strong')
  })

  it('phone-only row, unique match with same phone linked on another row → strong (live: Bakelo @ Store 146)', () => {
    const cands = buildCandidates(
      phoneOnly('09000003497'),
      preparePool([emp({ contact_number: '09000003497', detachment_id: null })]),
      noDuty, ctx({ linkedSamePhoneIds: new Set(['e1']) }),
    )
    expect(cands[0].evidence.linkedSamePhone).toBe(true)
    expect(tierOf(cands, { hasNameSignal: false })).toBe('strong')
  })

  it('phone-only unique match with NO corroboration stays suggested (live: Gorvena @ Sangandaan)', () => {
    const cands = buildCandidates(
      phoneOnly('09000006184'),
      preparePool([emp({ contact_number: '09000006184', detachment_id: null })]),
      noDuty, ctx({}),
    )
    expect(tierOf(cands, { hasNameSignal: false })).toBe('suggested')
  })

  it('phone shared by two employees (family phone) is not unique → never strong', () => {
    const cands = buildCandidates(
      phoneOnly('09000007100'),
      preparePool([
        emp({ id: 'e1', full_name: 'Cruz, Juan Jr.', detachment_id: 'd1' }),
        emp({ id: 'e2', full_name: 'Cruz, Juan Sr.', detachment_id: 'd1' }),
      ]),
      noDuty, ctx({}),
    )
    expect(cands).toHaveLength(2)
    expect(cands[0].evidence.phoneUnique).toBe(false)
    expect(tierOf(cands, { hasNameSignal: false })).not.toBe('strong')
  })

  it('phone-only unique match on a terminal record → Blocked, never strong (live: Ruvengala, awol_permanent)', () => {
    const cands = buildCandidates(
      phoneOnly('09000007383'),
      preparePool([emp({ contact_number: '09000007383', status: 'awol_permanent', detachment_id: 'd1' })]),
      noDuty, ctx({}),
    )
    expect(cands[0].linkable).toBe(false)
    expect(tierOf(cands, { hasNameSignal: false })).not.toBe('strong')
  })

  it('a nameless row is never strong without the explicit hasNameSignal:false opt-in', () => {
    const cands = buildCandidates(
      phoneOnly('09000004342'),
      preparePool([emp({ contact_number: '09000004342', detachment_id: 'd1' })]),
      noDuty, ctx({}),
    )
    expect(tierOf(cands)).toBe('suggested')
  })

  it('suspect phone (typed under a different name on a sibling slot) demotes and never goes strong (live: Blue Ridge)', () => {
    // Slot 5 typed "Sevoba, Radira" + slot 1's phone; the phone belongs to
    // the slot-1 guard. The phone candidate must not outrank on phone alone.
    const suspect = buildCandidates(
      slot({ guardName: 'Sevoba, Radira', guardPhone: '+639000008709' }),
      preparePool([emp({ full_name: 'Timidi, Ralece A.', contact_number: '09000008709', detachment_id: 'd1' })]),
      noDuty, ctx({ phoneSuspect: true }),
    )
    const clean = buildCandidates(
      slot({ guardName: 'Sevoba, Radira', guardPhone: '+639000008709' }),
      preparePool([emp({ full_name: 'Timidi, Ralece A.', contact_number: '09000008709', detachment_id: 'd1' })]),
      noDuty, ctx({}),
    )
    expect(suspect[0].evidence.phoneSuspect).toBe(true)
    expect(suspect[0].score).toBeLessThan(clean[0].score)
    expect(tierOf(suspect)).not.toBe('strong')
  })

  it('suspect phone blocks the nameless-strong path even when unique + corroborated', () => {
    const cands = buildCandidates(
      phoneOnly('09000008709'),
      preparePool([emp({ contact_number: '09000008709', detachment_id: 'd1' })]),
      noDuty, ctx({ phoneSuspect: true }),
    )
    expect(tierOf(cands, { hasNameSignal: false })).not.toBe('strong')
  })

  it('the group\'s already-linked reliever surfaces as a candidate even with no phone/name match (the 3 dead-end rows)', () => {
    const cands = buildCandidates(
      phoneOnly('09000003962'), // matches nobody
      preparePool([emp({ contact_number: '09000003221', full_name: 'Gurami, Timimi G.' })]),
      noDuty, ctx({ linkedRelieverIds: new Set(['e1']) }),
    )
    expect(cands).toHaveLength(1)
    expect(cands[0].evidence.linkedRelieverInGroup).toBe(true)
    expect(cands[0].evidence.phoneMatch).toBe(false)
    expect(tierOf(cands, { hasNameSignal: false })).toBe('suggested')
  })

  it('a departed record with decisive phone+name evidence is not sliced out by weak actives (live: Sebami @ Store 111)', () => {
    const cands = buildCandidates(
      slot({ guardName: 'Sebami Vosemi', guardPhone: '09000004398' }),
      preparePool([
        emp({ id: 'gone', full_name: 'Sebami, Vosemi Aram B.', contact_number: '09000004398', status: 'resigned' }),
        emp({ id: 'w1', full_name: 'Sedi, Kavo Rick C.', contact_number: null }),
        emp({ id: 'w2', full_name: 'Zusera, Ceceya C.', contact_number: null }),
        emp({ id: 'w3', full_name: 'Mitira, Lekavo C.', contact_number: null }),
      ]),
      noDuty,
    )
    expect(cands[0].employeeId).toBe('gone')
    expect(cands[0].linkable).toBe(false)
    expect(tierOf(cands)).not.toBe('strong')
  })

  it('suffix-conflict veto still caps a same-family candidate under the strong threshold with a group context', () => {
    const cands = buildCandidates(
      slot({ guardName: 'Cruz, Juan Jr.', guardPhone: '9000007100' }),
      preparePool([emp({ full_name: 'Cruz, Juan Sr.', detachment_id: 'd1' })]),
      noDuty, ctx({ scopeDetachmentIds: ['d1', 'd2'] }),
    )
    expect(tierOf(cands)).not.toBe('strong')
  })
})

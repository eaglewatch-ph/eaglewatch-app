import { describe, expect, it } from 'vitest'
import type { FormDefinition } from '../types'
import { resolveQuestions, type QuestionKey } from '../definition'
import { incidentPht } from '../incident-time'
import { buildAnswers, type PayloadInput } from '../payload'
import raw from './fixtures/form-def.synthetic.json'

const r = resolveQuestions(raw as unknown as FormDefinition)
if (!r.ok) throw new Error('fixture does not resolve')
const q = r.q

const FILED = '2026-11-03T15:30:00Z' // 23:30 PHT on 11-03
const TODAY = '2026-11-12'

function input(over: Partial<PayloadInput> = {}): PayloadInput {
  return {
    filedAtIso: FILED,
    incident: incidentPht('2026-11-03T12:15:00Z', 'sa likod', FILED), // 8:15 PM PHT
    todayPht: TODAY,
    store: { region: 'NORTH', pc: 'ALPHA', storeCode: '123', storeName: 'Synthetic Store', rgmName: 'Pat Sample', closedAtIso: null },
    mcdoColour: 'red',
    mcdoType: 'Defective CCTV System',
    texts: { who: 'Two men', what: 'CCTV was down', where: 'Back door', why: 'Unknown', how: 'Power loss' },
    guardFullName: 'Juan Dela Cruz',
    status: { source: 'sa', value: 'FOR FOLLOW-UP' },
    ...over,
  }
}
// the fixture's guard name is synthetic; the sent value is "SG <name>"
const ok = (i: PayloadInput) => {
  const res = buildAnswers(i, q)
  if (!res.ok) throw new Error(`holds: ${res.holds.join(',')}`)
  return res
}
const ans = (res: ReturnType<typeof ok>, key: QuestionKey) => res.answers.find((a) => a.questionId === q[key].id)?.answer1
const holds = (i: PayloadInput) => {
  const res = buildAnswers(i, q)
  return res.ok ? null : res.holds
}

describe('buildAnswers', () => {
  it('answers exactly the 17 questions of the taken branches', () => {
    const res = ok(input())
    expect(res.answers).toHaveLength(17)
    const ids = new Set(res.answers.map((a) => a.questionId))
    for (const k of ['pcSouth', 'pcVismin', 'typeBlue', 'typeOrange', 'typeGreen'] as QuestionKey[]) {
      expect(ids.has(q[k].id)).toBe(false)
    }
    expect(Object.keys(res.snapshot)).toHaveLength(17)
    expect(res.answers.every((a) => Object.keys(a).sort().join() === 'answer1,questionId')).toBe(true)
  })

  it('DATE REPORTED is the PHT day of the filing instant passed in (an offline-synced report keeps its real Submit day)', () => {
    // coalesce(filed_at, created_at) is resolved by the loader: filed on the 3rd, received on the 6th, so the 3rd arrives here.
    expect(ans(ok(input({ filedAtIso: '2026-11-03T10:00:00Z' })), 'dateReported')).toBe('2026-11-03')
    // filed late on the 3rd UTC = already the 4th in PHT
    expect(ans(ok(input({ filedAtIso: '2026-11-03T17:00:00Z' })), 'dateReported')).toBe('2026-11-04')
  })

  it('fills each answer from the right source', () => {
    const res = ok(input())
    expect(ans(res, 'dateReported')).toBe('2026-11-03')
    expect(ans(res, 'rro')).toBe('North RRO')
    expect(ans(res, 'pcNorth')).toBe('PC ALPHA')
    expect(ans(res, 'storeNumber')).toBe('123')
    expect(ans(res, 'storeName')).toBe('Synthetic Store')
    expect(ans(res, 'colour')).toBe('CODE RED (HIGH RISK / IMMEDIATE ACTION)')
    expect(ans(res, 'typeRed')).toBe('Defective CCTV System')
    expect(ans(res, 'who')).toBe('Two men')
    expect(ans(res, 'when')).toBe('November 3, 2026 8:15 PM — sa likod')
    expect(ans(res, 'rgm')).toBe('Pat Sample')
    expect(ans(res, 'agency')).toBe('EAGLEWATCH')
    expect(ans(res, 'reportedBy')).toBe('SG Juan Dela Cruz')
    expect(ans(res, 'status')).toBe('FOR FOLLOW-UP')
  })

  it('keys the snapshot by live title', () => {
    const res = ok(input())
    expect(res.snapshot[q.typeRed.title]).toBe('Defective CCTV System')
    expect(res.snapshot['STATUS OF INCIDENT']).toBe('FOR FOLLOW-UP')
  })

  it('uses the live choice text byte-exact (trailing space kept)', () => {
    const res = ok(input({ mcdoColour: 'orange', mcdoType: 'Fake Bill Detector ' }))
    expect(ans(res, 'typeOrange')).toBe('Fake Bill Detector ')
    expect(ans(res, 'colour')).toBe('CODE ORANGE (MEDIUM RISK)')
    expect(res.answers).toHaveLength(17)
    expect(ans(res, 'typeRed')).toBeUndefined()
  })

  it('sends the live status text (trailing space) for a status given without it', () => {
    const res = ok(input({ status: { source: 'sa', value: 'PROGRESS REPORT TO FOLLOW' } }))
    expect(ans(res, 'status')).toBe('PROGRESS REPORT TO FOLLOW ')
  })

  it('DATE REPORTED differs across the PHT midnight (23:30 vs 00:30)', () => {
    const a = ok(input({ filedAtIso: '2026-11-03T15:30:00Z' }))
    const b = ok(input({ filedAtIso: '2026-11-03T16:30:00Z' }))
    expect(ans(a, 'dateReported')).toBe('2026-11-03')
    expect(ans(b, 'dateReported')).toBe('2026-11-04')
  })

  it('When has no time or prose part when the incident has none', () => {
    const i = input({ incident: incidentPht('2026-11-03', null, FILED) })
    expect(ans(ok(i), 'when')).toBe('November 3, 2026')
    const j = input({ incident: incidentPht('2026-11-03T12:15:00Z', null, FILED) })
    expect(ans(ok(j), 'when')).toBe('November 3, 2026 8:15 PM')
  })

  it('empty or blank texts become N/A', () => {
    const res = ok(input({ texts: { who: '', what: '  ', where: null, why: '', how: 'x' } }))
    expect(ans(res, 'why')).toBe('N/A')
    expect(ans(res, 'who')).toBe('N/A')
    expect(ans(res, 'what')).toBe('N/A')
    expect(ans(res, 'where')).toBe('N/A')
    expect(ans(res, 'how')).toBe('x')
  })

  it('a SOUTH store answers only the South PC question', () => {
    const res = ok(input({ store: { ...input().store!, region: 'SOUTH', pc: 'CHARLIE' } }))
    expect(ans(res, 'rro')).toBe('South RRO')
    expect(ans(res, 'pcSouth')).toBe('PC CHARLIE')
    expect(ans(res, 'pcNorth')).toBeUndefined()
    expect(ans(res, 'pcVismin')).toBeUndefined()
    expect(res.answers).toHaveLength(17)
  })

  it('VISMIN maps to the VisMin+ RRO choice and its PC question', () => {
    const res = ok(input({ store: { ...input().store!, region: 'VISMIN', pc: 'ECHO' } }))
    expect(ans(res, 'rro')).toBe('VisMin+ RRO')
    expect(ans(res, 'pcVismin')).toBe('PC ECHO')
  })

  it('a PC that is not a live choice of the region is pc_not_in_form', () => {
    expect(holds(input({ store: { ...input().store!, pc: 'ZETA' } }))).toEqual(['pc_not_in_form'])
    // a PC that exists, but in another region
    expect(holds(input({ store: { ...input().store!, pc: 'CHARLIE' } }))).toEqual(['pc_not_in_form'])
  })

  it('missing store link / incomplete store', () => {
    expect(holds(input({ store: null }))).toEqual(['no_store_link'])
    expect(holds(input({ store: null, noStoreHold: 'no_roving_pick' }))).toEqual(['no_roving_pick'])
    expect(holds(input({ store: null, noStoreHold: 'no_store_link' }))).toEqual(['no_store_link'])
    expect(holds(input({ store: { ...input().store!, rgmName: null } }))).toEqual(['store_incomplete'])
    expect(holds(input({ store: { ...input().store!, rgmName: '  ' } }))).toEqual(['store_incomplete'])
    expect(holds(input({ store: { ...input().store!, region: null } }))).toEqual(['store_incomplete'])
    expect(holds(input({ store: { ...input().store!, pc: null } }))).toEqual(['store_incomplete'])
    expect(holds(input({ store: { ...input().store!, storeCode: null } }))).toEqual(['store_incomplete'])
    expect(holds(input({ store: { ...input().store!, storeName: '' } }))).toEqual(['store_incomplete'])
    expect(holds(input({ store: { ...input().store!, region: 'MARS' } }))).toEqual(['store_incomplete'])
  })

  it('too_long when any answer exceeds 4 000 chars (4 000 is fine)', () => {
    expect(holds(input({ texts: { ...input().texts, what: 'x'.repeat(4001) } }))).toEqual(['too_long'])
    expect(holds(input({ texts: { ...input().texts, what: 'x'.repeat(4000) } }))).toBeNull()
  })

  it('too_long counts the built When answer', () => {
    const i = input({ incident: incidentPht('2026-11-03T12:15:00Z', 'y'.repeat(3990), FILED) })
    expect(holds(i)).toEqual(['too_long'])
  })

  it('an incident on a later PHT day is incident_time_suspect', () => {
    const i = input({ incident: incidentPht('2026-11-04T00:00:00Z', null, '2026-11-03T13:00:00Z'), filedAtIso: '2026-11-03T13:00:00Z' })
    expect(holds(i)).toEqual(['incident_time_suspect'])
  })

  it('a later time on the same PHT day sends', () => {
    const i = input({ incident: incidentPht('2026-11-03T02:40:00Z', null, '2026-11-03T02:00:00Z'), filedAtIso: '2026-11-03T02:00:00Z' })
    expect(holds(i)).toBeNull()
  })

  it('a store closed before the incident day is store_closed; closed after is fine', () => {
    expect(holds(input({ store: { ...input().store!, closedAtIso: '2026-11-02T10:00:00Z' } }))).toEqual(['store_closed'])
    expect(holds(input({ store: { ...input().store!, closedAtIso: '2026-11-03T10:00:00Z' } }))).toBeNull()
    expect(holds(input({ store: { ...input().store!, closedAtIso: '2026-12-01T10:00:00Z' } }))).toBeNull()
  })

  it('reports every hold that applies', () => {
    const h = holds(input({ store: { ...input().store!, pc: 'ZETA', closedAtIso: '2026-11-02T10:00:00Z' } }))
    expect(h).toEqual(expect.arrayContaining(['pc_not_in_form', 'store_closed']))
  })

  it('a TYPE that is not a live choice of its colour is form_changed', () => {
    expect(holds(input({ mcdoType: 'Lost Item' }))).toEqual(['form_changed'])
    expect(holds(input({ mcdoType: 'Defective CCTV System ' }))).toEqual(['form_changed'])
  })

  it('a blank guard name is incomplete_answers', () => {
    expect(holds(input({ guardFullName: '  ' }))).toEqual(['incomplete_answers'])
  })

  it('a status the live form lacks is incomplete_answers', () => {
    const d = structuredClone(raw) as unknown as FormDefinition
    d.questions.find((x) => x.title === 'STATUS OF INCIDENT')!.choices = ['FOR FOLLOW-UP']
    d.questions.find((x) => x.title === 'STATUS OF INCIDENT')!.branchInfo = [null]
    const rr = resolveQuestions(d)
    if (!rr.ok) throw new Error('x')
    const res = buildAnswers(input({ status: { source: 'sa', value: 'CASE CLOSED' } }), rr.q)
    expect(res).toEqual({ ok: false, holds: ['incomplete_answers'] })
  })

  it('an agency choice the live form lacks is incomplete_answers', () => {
    const d = structuredClone(raw) as unknown as FormDefinition
    const a = d.questions.find((x) => x.title.startsWith('NAME OF THE STORE MANAGER'))!
    a.choices = ['SOMEONE ELSE']
    a.branchInfo = [null]
    const rr = resolveQuestions(d)
    if (!rr.ok) throw new Error('x')
    expect(buildAnswers(input(), rr.q)).toEqual({ ok: false, holds: ['incomplete_answers'] })
  })

  it('an RRO choice the live form lacks is incomplete_answers', () => {
    const d = structuredClone(raw) as unknown as FormDefinition
    const a = d.questions.find((x) => x.title === 'Restaurant Regional Organization')!
    a.choices = ['South RRO']
    a.branchInfo = [null]
    const rr = resolveQuestions(d)
    if (!rr.ok) throw new Error('x')
    expect(buildAnswers(input(), rr.q)).toEqual({ ok: false, holds: ['incomplete_answers'] })
  })

  it('same input gives the same hash; a changed answer changes it', () => {
    const a = ok(input())
    const b = ok(input())
    expect(a.hash).toBe(b.hash)
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(ok(input({ texts: { ...input().texts, who: 'Someone else' } })).hash).not.toBe(a.hash)
  })

  describe('rule status', () => {
    const rule = (over: Partial<Extract<PayloadInput['status'], { source: 'rule' }>> = {}): PayloadInput['status'] => ({
      source: 'rule', ongoing: false, caseClosed: false, isUpdate: false, chainOpenUntil: null, ...over,
    })

    it('a 25-day-old incident built 6 days after filing is CASE CLOSED', () => {
      // incident Oct 5 PHT, filed Oct 30, built Nov 5 -> 31 days old
      const filed = '2026-10-30T02:00:00Z'
      const i = input({
        filedAtIso: filed,
        incident: incidentPht('2026-10-05T02:00:00Z', null, filed),
        todayPht: '2026-11-05',
        status: rule(),
      })
      expect(ans(ok(i), 'status')).toBe('CASE CLOSED')
    })

    it('a recent incident defaults to FOR FOLLOW-UP', () => {
      expect(ans(ok(input({ status: rule() })), 'status')).toBe('FOR FOLLOW-UP')
    })

    it('a ticked type is CASE CLOSED inside 30 days, but an open ongoing chain keeps its status', () => {
      expect(ans(ok(input({ status: rule({ caseClosed: true }) })), 'status')).toBe('CASE CLOSED')
      const s = rule({ ongoing: true, caseClosed: true, isUpdate: false, chainOpenUntil: '2026-11-20' })
      expect(ans(ok(input({ status: s })), 'status')).toBe('FOR FOLLOW-UP')
    })

    it('an update inside an open chain is PROGRESS REPORT TO FOLLOW (live text)', () => {
      const s = rule({ ongoing: true, isUpdate: true, chainOpenUntil: '2026-11-20' })
      expect(ans(ok(input({ status: s })), 'status')).toBe('PROGRESS REPORT TO FOLLOW ')
    })
  })

  it('never logs answer text', async () => {
    const { vi } = await import('vitest')
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    ok(input())
    holds(input({ store: null }))
    for (const s of spies) {
      expect(s).not.toHaveBeenCalled()
      s.mockRestore()
    }
  })
})


// A form whose region PC questions offer the live McDo labels (the fixture's are synthetic ALPHA/BRAVO).
function withPcChoices(over: Partial<Record<'pcNorth' | 'pcSouth', string[]>>): typeof q {
  const out = { ...q }
  for (const [k, choices] of Object.entries(over) as Array<['pcNorth' | 'pcSouth', string[]]>) {
    out[k] = { ...q[k], choices }
  }
  return out
}
const LIVE_NORTH = ['PC AYA', 'PC ARIES', 'PC ERIC', 'PC HENRY', 'PC CARLO']
const LIVE_SOUTH = ['PC KELLY', 'PC JEQ', 'PC JEN', 'PC MARLON', 'PC PARITZ']
const live = withPcChoices({ pcNorth: LIVE_NORTH, pcSouth: LIVE_SOUTH })
const storeOf = (region: string, pc: string) => ({
  region, pc, storeCode: '123', storeName: 'Synthetic Store', rgmName: 'Pat Sample', closedAtIso: null,
})
const pcAnswer = (form: typeof q, region: string, pc: string, key: 'pcNorth' | 'pcSouth' = 'pcNorth') => {
  const res = buildAnswers(input({ store: storeOf(region, pc) }), form)
  if (!res.ok) return { holds: res.holds }
  return { pc: res.answers.find((a) => a.questionId === form[key].id)?.answer1 }
}

describe('buildAnswers PC fallback (owner decision 2026-11-17)', () => {
  it('NORTH FLENN is filed under PC ERIC', () => {
    expect(pcAnswer(live, 'NORTH', 'FLENN')).toEqual({ pc: 'PC ERIC' })
  })

  it('NORTH JEQ is filed under PC ARIES', () => {
    expect(pcAnswer(live, 'NORTH', 'JEQ')).toEqual({ pc: 'PC ARIES' })
  })

  it('the alias matches case and spacing the way live choices do', () => {
    expect(pcAnswer(live, 'north', '  flenn ')).toEqual({ pc: 'PC ERIC' })
  })

  it('the store own PC wins when it is on the form: NORTH ARIES stays ARIES, SOUTH JEQ stays PC JEQ', () => {
    expect(pcAnswer(live, 'NORTH', 'ARIES')).toEqual({ pc: 'PC ARIES' })
    expect(pcAnswer(live, 'SOUTH', 'JEQ', 'pcSouth')).toEqual({ pc: 'PC JEQ' })
    // and a NORTH form that does list FLENN keeps FLENN
    const withFlenn = withPcChoices({ pcNorth: [...LIVE_NORTH, 'PC FLENN'] })
    expect(pcAnswer(withFlenn, 'NORTH', 'FLENN')).toEqual({ pc: 'PC FLENN' })
  })

  it('an alias target missing from the live form is still held pc_not_in_form', () => {
    const noEric = withPcChoices({ pcNorth: LIVE_NORTH.filter((c) => c !== 'PC ERIC') })
    expect(pcAnswer(noEric, 'NORTH', 'FLENN')).toEqual({ holds: ['pc_not_in_form'] })
  })

  it('a PC with no alias, and an alias in the wrong region, stay held', () => {
    expect(pcAnswer(live, 'NORTH', 'NOBODY')).toEqual({ holds: ['pc_not_in_form'] })
    expect(pcAnswer(live, 'SOUTH', 'FLENN', 'pcSouth')).toEqual({ holds: ['pc_not_in_form'] })
  })
})

describe('buildAnswers When prose', () => {
  const whenFor = (prose: string) => {
    const i = input({ incident: incidentPht('2026-11-17', prose, '2026-11-17T10:00:00Z') })
    return ans(ok(i), 'when')
  }

  it('drops prose that only restates the incident day', () => {
    for (const p of ['Nov. 17, 2026', 'November 17, 2026', '11/17/2026', '2026-11-17', 'Nov 17 2026', ' November 17, 2026. ', '17 November 2026']) {
      expect(whenFor(p), p).toBe('November 17, 2026')
    }
  })

  it('keeps prose that says more, or names another day', () => {
    expect(whenFor('November 17, 2026 around lunch')).toBe('November 17, 2026 — November 17, 2026 around lunch')
    expect(whenFor('November 17, 2026 8:15 PM')).toBe('November 17, 2026 — November 17, 2026 8:15 PM')
    expect(whenFor('sa likod')).toBe('November 17, 2026 — sa likod')
    expect(whenFor('November 16, 2026')).toBe('November 17, 2026 — November 16, 2026')
  })

  it('keeps the time and drops the restated day together', () => {
    const i = input({ incident: incidentPht('2026-11-17T12:15:00Z', 'Nov. 17, 2026', '2026-11-17T14:00:00Z') })
    expect(ans(ok(i), 'when')).toBe('November 17, 2026 8:15 PM')
  })
})

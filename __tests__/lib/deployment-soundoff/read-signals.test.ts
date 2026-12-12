import { describe, it, expect } from 'vitest'
import { assembleArrivalSignals } from '@/lib/deployment-soundoff/read'

const EFFECTIVE = '2026-06-10'

describe('assembleArrivalSignals — explicit', () => {
  const base = { effectiveDate: EFFECTIVE, shift: 'DS' as const, darEntries: [], dailySoundoffs: [] }

  it('uses the live sound-off when there is no legacy one', () => {
    const out = assembleArrivalSignals({
      ...base,
      liveSoundoff: { soundedOffAt: '2026-06-10T08:30:00Z', method: 'verified' },
      legacyAoSoundoff: null,
    })
    expect(out.explicit).toEqual({ soundedOffAt: '2026-06-10T08:30:00Z', method: 'verified' })
  })

  it('uses the legacy ao_sounded_off (as relayed) when there is no live sound-off', () => {
    const out = assembleArrivalSignals({
      ...base,
      liveSoundoff: null,
      legacyAoSoundoff: { soundedOffAt: '2026-06-10T05:55:00Z' },
    })
    expect(out.explicit).toEqual({ soundedOffAt: '2026-06-10T05:55:00Z', method: 'relayed' })
  })

  it('legacy ao_sounded_off earlier than the live sound-off wins', () => {
    const out = assembleArrivalSignals({
      ...base,
      liveSoundoff: { soundedOffAt: '2026-06-10T07:00:00Z', method: 'verified' },
      legacyAoSoundoff: { soundedOffAt: '2026-06-10T05:55:00Z' },
    })
    expect(out.explicit).toEqual({ soundedOffAt: '2026-06-10T05:55:00Z', method: 'relayed' })
  })

  it('the live sound-off wins when it is earlier than the legacy one', () => {
    const out = assembleArrivalSignals({
      ...base,
      liveSoundoff: { soundedOffAt: '2026-06-10T05:00:00Z', method: 'verified' },
      legacyAoSoundoff: { soundedOffAt: '2026-06-10T05:55:00Z' },
    })
    expect(out.explicit).toEqual({ soundedOffAt: '2026-06-10T05:00:00Z', method: 'verified' })
  })
})

describe('assembleArrivalSignals — DAR', () => {
  it('excludes a DAR entry at an old date (work_date < effective)', () => {
    const out = assembleArrivalSignals({
      effectiveDate: EFFECTIVE,
      shift: 'DS',
      liveSoundoff: null,
      legacyAoSoundoff: null,
      darEntries: [
        { workDate: '2026-06-09', shift: 'DS', timeIn: '2026-06-09T06:00:00Z' }, // before transfer
        { workDate: '2026-06-11', shift: 'DS', timeIn: '2026-06-11T06:10:00Z' },
      ],
      dailySoundoffs: [],
    })
    expect(out.darTimeIn).toBe('2026-06-11T06:10:00Z')
  })

  it('excludes wrong-shift DAR when shift is known', () => {
    const out = assembleArrivalSignals({
      effectiveDate: EFFECTIVE,
      shift: 'DS',
      liveSoundoff: null,
      legacyAoSoundoff: null,
      darEntries: [
        { workDate: '2026-06-10', shift: 'NS', timeIn: '2026-06-10T18:00:00Z' }, // wrong shift
        { workDate: '2026-06-12', shift: 'DS', timeIn: '2026-06-12T06:00:00Z' },
      ],
      dailySoundoffs: [],
    })
    expect(out.darTimeIn).toBe('2026-06-12T06:00:00Z')
  })

  it('accepts any shift when shift is null, earliest time_in wins', () => {
    const out = assembleArrivalSignals({
      effectiveDate: EFFECTIVE,
      shift: null,
      liveSoundoff: null,
      legacyAoSoundoff: null,
      darEntries: [
        { workDate: '2026-06-10', shift: 'NS', timeIn: '2026-06-10T18:00:00Z' },
        { workDate: '2026-06-10', shift: 'DS', timeIn: '2026-06-10T06:00:00Z' },
      ],
      dailySoundoffs: [],
    })
    expect(out.darTimeIn).toBe('2026-06-10T06:00:00Z')
  })

  it('ignores DAR rows with no time_in', () => {
    const out = assembleArrivalSignals({
      effectiveDate: EFFECTIVE,
      shift: 'DS',
      liveSoundoff: null,
      legacyAoSoundoff: null,
      darEntries: [{ workDate: '2026-06-10', shift: 'DS', timeIn: null }],
      dailySoundoffs: [],
    })
    expect(out.darTimeIn).toBeNull()
  })
})

describe('assembleArrivalSignals — daily soundoff', () => {
  it('date-boundary: a start submitted on the effective date counts', () => {
    const out = assembleArrivalSignals({
      effectiveDate: EFFECTIVE,
      shift: 'DS',
      liveSoundoff: null,
      legacyAoSoundoff: null,
      darEntries: [],
      dailySoundoffs: [
        { submittedAt: '2026-06-09T23:50:00Z', shift: 'DS' }, // day before — excluded
        { submittedAt: '2026-06-10T06:00:00Z', shift: 'DS' }, // == effective — included
      ],
    })
    expect(out.soundoffStartAt).toBe('2026-06-10T06:00:00Z')
  })

  it('accepts any shift when shift is null, earliest start wins', () => {
    const out = assembleArrivalSignals({
      effectiveDate: EFFECTIVE,
      shift: null,
      liveSoundoff: null,
      legacyAoSoundoff: null,
      darEntries: [],
      dailySoundoffs: [{ submittedAt: '2026-06-10T18:00:00Z', shift: 'NS' }],
    })
    expect(out.soundoffStartAt).toBe('2026-06-10T18:00:00Z')
  })

  it('excludes wrong-shift daily soundoff when shift is known', () => {
    const out = assembleArrivalSignals({
      effectiveDate: EFFECTIVE,
      shift: 'NS',
      liveSoundoff: null,
      legacyAoSoundoff: null,
      darEntries: [],
      dailySoundoffs: [
        { submittedAt: '2026-06-10T06:00:00Z', shift: 'DS' },
        { submittedAt: '2026-06-10T18:00:00Z', shift: 'NS' },
      ],
    })
    expect(out.soundoffStartAt).toBe('2026-06-10T18:00:00Z')
  })
})

describe('assembleArrivalSignals — empty', () => {
  it('empty inputs → explicit null, dar/soundoff null', () => {
    const out = assembleArrivalSignals({
      effectiveDate: EFFECTIVE,
      shift: 'DS',
      liveSoundoff: null,
      legacyAoSoundoff: null,
      darEntries: [],
      dailySoundoffs: [],
    })
    expect(out.explicit).toBeNull()
    expect(out.darTimeIn).toBeNull()
    expect(out.soundoffStartAt).toBeNull()
  })
})

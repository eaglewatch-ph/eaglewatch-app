import { describe, it, expect } from 'vitest';
import { phtDow, formatPhtTime, normalizeTimeForSave, normalizeShiftTimesForSave, endsBeforeStart, canonicalIsoTimestamp, exceedsStorableHours } from '@/lib/dar/pht-time';
import { isoToPhtLocal, phtLocalToIso } from '@/lib/datetime/pht';

describe('formatPhtTime — scheduled pre-fill (bare time-of-day)', () => {
  it('passes a bare HH:MM through unchanged', () => {
    expect(formatPhtTime('06:00')).toBe('06:00');
  });
  it('truncates a Postgres time HH:MM:SS to HH:MM (duty-window / per-post hours)', () => {
    // Regression: `time` columns serialize as 'HH:MM:SS'; a raw value rendered
    // blank in the <input type="time"> before this truncation.
    expect(formatPhtTime('08:00:00')).toBe('08:00');
  });
  it('still formats a real ISO timestamp to PHT HH:MM', () => {
    expect(formatPhtTime('2026-07-08T06:30:00+08:00')).toBe('06:30');
  });
  it('returns empty string for null/undefined', () => {
    expect(formatPhtTime(null)).toBe('');
    expect(formatPhtTime(undefined)).toBe('');
  });
});

describe('normalizeTimeForSave — persist a scheduled pre-fill as timestamptz', () => {
  const WD = '2026-07-08';
  it('converts a bare HH:MM to a PHT timestamptz anchored on the work date', () => {
    expect(normalizeTimeForSave('06:00', WD)).toBe('2026-07-08T06:00:00+08:00');
  });
  it('converts a Postgres HH:MM:SS (truncating seconds) — must not crash the save', () => {
    // Regression: without truncation this reached the DB as '08:00:00' and
    // failed `::timestamptz`, blocking the entire DAR save for any detachment
    // with configured duty windows.
    expect(normalizeTimeForSave('08:00:00', WD)).toBe('2026-07-08T08:00:00+08:00');
  });
  it('passes an already-ISO value through unchanged', () => {
    expect(normalizeTimeForSave('2026-07-08T11:11:00+08:00', WD)).toBe('2026-07-08T11:11:00+08:00');
  });
  it('returns null for null/empty', () => {
    expect(normalizeTimeForSave(null, WD)).toBeNull();
    expect(normalizeTimeForSave('', WD)).toBeNull();
  });
});

describe('phtDow', () => {
  it('returns the PHT weekday for a date string regardless of runner TZ', () => {
    // 2026-05-01 is a Friday in PHT (and also a Friday everywhere else,
    // but the test verifies the helper anchors on PHT-noon).
    expect(phtDow('2026-05-01')).toBe('friday');
  });

  it('handles all 7 days correctly for a known week', () => {
    expect(phtDow('2026-05-17')).toBe('sunday');
    expect(phtDow('2026-05-18')).toBe('monday');
    expect(phtDow('2026-05-19')).toBe('tuesday');
    expect(phtDow('2026-05-20')).toBe('wednesday');
    expect(phtDow('2026-05-21')).toBe('thursday');
    expect(phtDow('2026-05-22')).toBe('friday');
    expect(phtDow('2026-05-23')).toBe('saturday');
  });
});

// The exact chain that made DAR unfileable at Inoza Tower on 2026-09-11:
// buildRoster pre-fills a bare 'HH:MM' -> DARMobileCards rendered it into a
// <input type="datetime-local"> -> the browser showed an EMPTY field -> the
// bare string was posted to a timestamptz column -> 22007.
describe('DARMobileCards datetime-local round-trip (the §0 chain)', () => {
  const WD = '2026-09-10';

  // Positive control: without the anchor the input value is empty, which is
  // precisely the blank field 22 of 22 cards rendered. If this ever starts
  // returning a value, the anchoring step below has stopped being the thing
  // under test.
  it('a bare HH:MM is NOT a valid datetime-local value', () => {
    expect(isoToPhtLocal('07:00')).toBe('');
  });

  it('anchoring the pre-fill makes it render as the PHT wall-clock the DC set', () => {
    expect(isoToPhtLocal(normalizeTimeForSave('07:00', WD))).toBe('2026-09-10T07:00');
    expect(isoToPhtLocal(normalizeTimeForSave('19:00', WD))).toBe('2026-09-10T19:00');
  });

  it('a stored instant renders as PHT, not as its UTC digits', () => {
    // 2026-09-10 07:00 PHT is 2026-09-09 23:00 UTC. `.slice(0, 16)` showed
    // '2026-09-09T23:00' — the 8h jump the controlled input made on every pick.
    const stored = '2026-09-09T23:00:00.000Z';
    expect(stored.slice(0, 16)).toBe('2026-09-09T23:00');
    expect(isoToPhtLocal(stored)).toBe('2026-09-10T07:00');
  });

  it('what the picker gives back is the instant the DC meant', () => {
    expect(phtLocalToIso('2026-09-10T07:00')).toBe('2026-09-09T23:00:00.000Z');
  });

  it('round-trips: pre-fill -> render -> pick -> store -> render again', () => {
    const anchored = normalizeTimeForSave('07:00', WD);
    const shown = isoToPhtLocal(anchored);
    const stored = phtLocalToIso(shown);
    expect(new Date(stored!).getTime()).toBe(new Date(anchored!).getTime());
    expect(isoToPhtLocal(stored)).toBe(shown);
  });

  it('anchors each end independently — which is why the PAIR helper exists', () => {
    // normalizeTimeForSave on its own has no idea the two ends belong to one
    // shift, so 19:00 -> 07:00 both land on WD. normalizeShiftTimesForSave is
    // the caller-facing helper; see its own describe block below.
    const tin = normalizeTimeForSave('19:00', WD)!;
    const tout = normalizeTimeForSave('07:00', WD)!;
    expect(new Date(tout).getTime()).toBeLessThan(new Date(tin).getTime());
  });
});

// Proven live on 2026-09-08 at Inoza Tower during the PR1 V1 smoke: the NS
// window 19:00 -> 07:00 anchored BOTH ends to the work date, so time_out
// preceded time_in and upsert_dtr_from_dar wrote hours_worked = -12.00 into
// payroll for 4 of 11 rows, flagged is_undertime, with no CHECK to catch it.
describe('normalizeShiftTimesForSave — night shift crosses midnight', () => {
  const WD = '2026-09-08';

  it('rolls a pre-filled NS end to the next day', () => {
    const { timeIn, timeOut } = normalizeShiftTimesForSave('19:00', '07:00', WD);
    expect(timeIn).toBe('2026-09-08T19:00:00+08:00');
    expect(timeOut).toBe('2026-09-09T07:00:00+08:00');
    const hours = (new Date(timeOut!).getTime() - new Date(timeIn!).getTime()) / 3600000;
    expect(hours).toBe(12);
  });

  it('leaves a day shift on the work date', () => {
    const { timeIn, timeOut } = normalizeShiftTimesForSave('07:00', '19:00', WD);
    expect(timeIn).toBe('2026-09-08T07:00:00+08:00');
    expect(timeOut).toBe('2026-09-08T19:00:00+08:00');
  });

  it('treats an equal-ends window as a 24-hour post, not a zero-hour one', () => {
    const { timeIn, timeOut } = normalizeShiftTimesForSave('07:00', '07:00', WD);
    expect((new Date(timeOut!).getTime() - new Date(timeIn!).getTime()) / 3600000).toBe(24);
  });

  it('rolls across a month boundary', () => {
    const { timeOut } = normalizeShiftTimesForSave('19:00', '07:00', '2026-09-30');
    expect(timeOut).toBe('2026-10-01T07:00:00+08:00');
  });

  it('does NOT move a time the supervisor picked themselves', () => {
    // A datetime-local carries its own date; rolling it would overwrite what
    // they chose. performDarSubmit refuses a backwards pair instead.
    const picked = '2026-09-08T03:00:00.000Z';
    const { timeOut } = normalizeShiftTimesForSave('2026-09-08T19:00:00+08:00', picked, WD);
    expect(timeOut).toBe(picked);
  });

  it('leaves a lone pre-filled end where it is when there is no start to compare', () => {
    const { timeIn, timeOut } = normalizeShiftTimesForSave(null, '07:00', WD);
    expect(timeIn).toBeNull();
    expect(timeOut).toBe('2026-09-08T07:00:00+08:00');
  });

  it('passes nulls straight through', () => {
    expect(normalizeShiftTimesForSave(null, null, WD)).toEqual({ timeIn: null, timeOut: null });
  });
});

describe('endsBeforeStart — the backwards pair every DAR write path refuses', () => {
  it('is true when the end is before the start', () => {
    expect(endsBeforeStart('2026-09-08T19:00:00+08:00', '2026-09-08T07:00:00+08:00')).toBe(true);
  });

  it('is true when the ends are EQUAL — a zero-hour shift is not a shift', () => {
    expect(endsBeforeStart('2026-09-08T07:00:00+08:00', '2026-09-08T07:00:00+08:00')).toBe(true);
  });

  it('is false for a night shift already rolled to the next day', () => {
    const { timeIn, timeOut } = normalizeShiftTimesForSave('19:00', '07:00', '2026-09-08');
    expect(endsBeforeStart(timeIn, timeOut)).toBe(false);
  });

  it('is false when either end is missing — a mid-shift DAR is legitimate', () => {
    expect(endsBeforeStart('2026-09-08T07:00:00+08:00', null)).toBe(false);
    expect(endsBeforeStart(null, '2026-09-08T19:00:00+08:00')).toBe(false);
    expect(endsBeforeStart(null, null)).toBe(false);
  });

  it('is false for an unparseable value rather than blocking the write on a guess', () => {
    expect(endsBeforeStart('not-a-time', '2026-09-08T19:00:00+08:00')).toBe(false);
  });

  it('compares INSTANTS, not spellings — the same moment in two notations', () => {
    // 11:00Z === 19:00+08:00, so this end is NOT after its 19:00+08:00 start.
    expect(endsBeforeStart('2026-09-08T19:00:00+08:00', '2026-09-08T11:00:00Z')).toBe(true);
  });
});

describe('canonicalIsoTimestamp — the written calendar value must be real', () => {
  it('refuses 2026-02-29 instead of letting Date roll it to 1 March (a day nobody wrote would be stored)', () => {
    expect(canonicalIsoTimestamp('2026-02-29T07:00:00Z')).toBeNull()
    expect(canonicalIsoTimestamp('2026-04-31T07:00:00+08:00')).toBeNull()
    expect(canonicalIsoTimestamp('2026-06-15T24:00:00Z')).toBeNull()
    expect(canonicalIsoTimestamp('2026-06-15T07:60:00Z')).toBeNull()
    expect(canonicalIsoTimestamp('2026-06-15T07:00:60Z')).toBeNull()
  })
  it('still accepts a real leap day and an ordinary offset instant', () => {
    expect(canonicalIsoTimestamp('2028-02-29T07:00:00Z')).toBe('2028-02-29T07:00:00.000Z')
    expect(canonicalIsoTimestamp('2026-03-01T07:00:00+08:00')).toBe('2026-02-28T23:00:00.000Z')
  })
  it('makes the span check refuse an impossible day', () => {
    expect(exceedsStorableHours('2026-02-28T07:00:00Z', '2026-02-29T07:00:00Z')).toBe(true)
    expect(exceedsStorableHours('2028-02-28T07:00:00Z', '2028-02-29T07:00:00Z')).toBe(false)
  })
})

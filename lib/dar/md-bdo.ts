export type MdBdoPattern = '4:1' | '5:1' | '6:1';
export type CommandRole = 'dc' | 'adc';
export type Weekday =
  | 'sunday' | 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday';

const WEEKDAYS: Weekday[] = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];

export function parsePattern(p: string | null): { work: number; off: number } | null {
  if (!p) return null;
  const m = /^(\d+):(\d+)$/.exec(p);
  if (!m) return null;
  return { work: Number(m[1]), off: Number(m[2]) };
}

export function equitableN(regularCount: number, relieverCount: number): number {
  if (relieverCount <= 0) return 0;
  return Math.floor(regularCount / relieverCount);
}

function weekdayInPHT(d: Date): Weekday {
  // d should be a PHT-noon Date (CLAUDE.md invariant #5); getUTCDay() then returns
  // the PHT weekday because 12:00 +08:00 = 04:00 UTC same calendar day.
  return WEEKDAYS[d.getUTCDay()];
}

export function commandDayOffViolation(input: {
  role: CommandRole;
  assignedDayOff: string | null;
  workDate: Date;
  hadDayOffCode: boolean;
}): { role: CommandRole; expected: Weekday; took: Weekday } | null {
  if (!input.hadDayOffCode) return null;
  if (input.assignedDayOff == null || input.assignedDayOff === 'standard') return null;
  const expected = input.assignedDayOff as Weekday;
  const took = weekdayInPHT(input.workDate);
  if (took === expected) return null;
  return { role: input.role, expected, took };
}

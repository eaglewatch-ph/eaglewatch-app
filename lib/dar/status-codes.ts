export const DAR_STATUS_CODES = [
  { code: 'present',  label: 'Present',                  color: 'emerald' },
  { code: 'day_off',  label: 'Day Off',                  color: 'slate'   },
  { code: 'AUGMENT',  label: 'Augmentation',             color: 'sky'     },
  { code: 'BORROWED', label: 'Borrowed out (at another site)', color: 'sky' },
  { code: 'VL',       label: 'Vacation Leave',           color: 'amber'   },
  { code: 'EL',       label: 'Emergency Leave',          color: 'amber'   },
  { code: 'SL',       label: 'Sick Leave',               color: 'amber'   },
  { code: 'PL',       label: 'Paternity/Maternity Lv.',  color: 'amber'   },
  { code: 'ML',       label: 'Mourning Leave',           color: 'amber'   },
  { code: 'TRN',      label: 'Training',                 color: 'violet'  },
  { code: 'EDL',      label: 'Educational Leave',        color: 'violet'  },
  { code: '201L',     label: '201-file Leave',           color: 'violet'  },
  { code: 'AWOL',     label: 'AWOL',                     color: 'rose'    },
  { code: 'SUSP',     label: 'Suspended',                color: 'rose'    },
  { code: 'UI',       label: 'Under Investigation',      color: 'rose'    },
  { code: 'RTB',      label: 'Returned to Bench',        color: 'zinc'    },
] as const;

export type DarStatusCode = typeof DAR_STATUS_CODES[number]['code'];

// AUTHORITY: `dar_status_codes` on the DB — `counts_as_present`, `dtr_status`
// (20260907190000) and `propagates_to_dtr` (20260911200000) are what
// upsert_dtr_from_dar() actually reads. These sets are the render-side mirror;
// keep them in step.
//
// BORROWED left this set on 2026-09-11. The guard is standing a post at ANOTHER
// detachment that day, so the home site's row is a roster fact and not an
// attendance claim: it needs no time in, and it writes no dtr_entries row at
// all (dtr_entries is UNIQUE(guard_id, work_date) — the host site's DAR owns
// their one row). See the migration header.
const PRESENT_CODES = new Set<DarStatusCode>(['present','AUGMENT']);

// Codes that write NOTHING to dtr_entries — the `propagates_to_dtr = false`
// mirror. NOT the same as "not present": a leave code still writes a row with
// 0 hours, which would overwrite the host site's real hours.
const NON_PAYROLL_CODES = new Set<DarStatusCode>(['BORROWED']);

/** Does a row with this status claim the guard's one payroll row for the day? */
export const claimsPayrollRow = (c: string): boolean =>
  !NON_PAYROLL_CODES.has(c as DarStatusCode);

// All EIGHT leave codes. This set said VL/EL/SL/PL/ML for months — the same
// five-instead-of-eight slip lib/movements/leave-window.ts was written to end
// on the movement side, where it silently read paternity, educational and
// 201-completion leave as ordinary duty.
//
// AWOL / SUSP / UI / RTB are deliberately absent: a guard who is unavailable
// is not a guard who is resting, which is exactly why they map to DTR
// `absent` and not `leave`.
const LEAVE_CODES   = new Set<DarStatusCode>([
  'VL','EL','SL','PL','ML','TRN','EDL','201L',
]);

export const isPresentCode = (c: string): c is DarStatusCode => PRESENT_CODES.has(c as DarStatusCode);
export const isLeaveCode   = (c: string): c is DarStatusCode => LEAVE_CODES.has(c as DarStatusCode);

export function statusColor(c: string): string {
  return DAR_STATUS_CODES.find(s => s.code === c)?.color ?? 'zinc';
}

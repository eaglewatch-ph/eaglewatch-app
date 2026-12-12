// #2900 PR 5: the single filing (_gm_file_movement_core) refuses a row key outside gm_input_columns('file', type). The list is the union of the keys the call sites SERIALIZE today.
// Catches: (1) a real call site starting to send a key the list lacks (every filing by the previous AND the new deploy would then fail 22023); (2) the TS list and the SQL list
// drifting apart; (3) an owned column (review / cancel / return / licence columns, applied_seq, source_leave_application_id) sneaking into the list.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALL_MOVEMENT_TYPES, REQUIRES_END, parseMovementPayload } from '../payload'
import { EXIT_SUB_REASON_LABEL } from '../labels'
import { AO_QUICK_FILE_COLUMNS, FILE_INPUT_TYPES, fileInputColumns, submitInputColumns } from '../file-input-columns'
import { rbtdLeaveDurationDays } from '../rbtd-duration'
import { DUP_AUTOFLAG_NOTES } from '../duplicate'
import { PATERNITY_LEAVE_MAX_DAYS, MATERNITY_LEAVE_MAX_DAYS } from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/form-validation'
import { RATE_LIMITS } from '@/lib/rate-limit/limits'
import { countRbtdViolations, mapLeaveTypeForCompliance } from '@/lib/leave/compliance'
import { buildAoQuickFileRow, TRAINING_WARNING_KEYS } from '../ao-quick-file-row'
import { SUPERVISOR_FILABLE_MOVEMENT_TYPES, TERMINAL_FILABLE_MOVEMENT_TYPES } from '@/lib/quick-file/available-types'

// A FormData whose every key the parser reads carries a value, so every conditional key is emitted.
function maximalFormData(type: string): FormData {
  const set: Record<string, string> = {
    guardId: 'g', detachmentId: 'd', movementType: type, effectiveDate: '2026-01-01', expectedReturn: '2026-01-05', shift: 'DS',
    exitSubReason: Object.keys(EXIT_SUB_REASON_LABEL)[0], desirable: 'true', mayReapply: 'true', recalledGuardData: '{"a":1}', extendedGuardData: '{"a":1}',
    suspReturnAfter: '1', rbtdRecommendation: 'back_to_duty',
  }
  return { get: (k: string) => (k === 'rbtd_attachment_url' ? null : k in set ? set[k] : '2026-01-01T08:00'), getAll: () => [] } as unknown as FormData
}

const OWNED = [
  'id', 'created_at', 'submitted_by', 'review_status', 'reviewer_id', 'reviewed_at', 'applied_to_status', 'prior_status', 'prior_detachment_id', 'duplicate_of', 'cancelled_at', 'cancelled_by',
  'cancel_reason', 'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id', 'licence_override_reason', 'licence_override_by', 'licence_override_at',
  'applied_seq', 'source_leave_application_id', 'returned_by', 'returned_at',
]

describe('gm_input_columns(file): every serialized call-site key is in the list', () => {
  const parseable = (ALL_MOVEMENT_TYPES as readonly string[]).filter((t) => t !== 'request_back_to_duty')
  for (const type of parseable) {
    it(`submitMovement's admin row for ${type} (parseMovementPayload + photo_urls + training_warning)`, () => {
      const parsed = parseMovementPayload(maximalFormData(type))
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
      if (!parsed.ok) return
      const row: Record<string, unknown> = { ...parsed.payload, photo_urls: [] }
      if (type === 'assignment_order') row.training_warning = Object.fromEntries(TRAINING_WARNING_KEYS.map((k) => [k, null]))
      const list = fileInputColumns(type)
      expect(list, `${type} must be a filing type`).not.toBeNull()
      const extra = Object.keys(row).filter((k) => !list!.includes(k))
      expect(extra, `keys the call site sends that gm_input_columns('file', '${type}') lacks`).toEqual([])
    })
  }

  for (const type of ['assignment_order', 'for_interview', 'for_ojt']) {
    it(`the AO quick-file row for ${type}`, () => {
      const row = buildAoQuickFileRow({
        guardId: 'g', detachmentId: 'd', movementType: type, reportDate: '2026-01-01', reportTime: '08:00', shift: 'DS', soundedOff: true, soundedOffAtIso: '2026-01-01T08:00:00+08:00',
        sicId: 's', remarks: 'r', firearmKind: 'k', firearmMakeCal: 'm', firearmSerial: 's', firearmLicValidity: 'v',
      })
      if (type === 'assignment_order') row.training_warning = Object.fromEntries(TRAINING_WARNING_KEYS.map((k) => [k, null]))
      const list = fileInputColumns(type)!
      expect(Object.keys(row).filter((k) => !list.includes(k))).toEqual([])
      for (const c of AO_QUICK_FILE_COLUMNS) expect(Object.keys(row)).toContain(c)
    })
  }

  it('request_back_to_duty and an unknown type have no filing list', () => {
    expect(fileInputColumns('request_back_to_duty')).toBeNull()
    expect(fileInputColumns('not_a_type')).toBeNull()
  })

  it('no list names a column the function owns', () => {
    for (const t of FILE_INPUT_TYPES) expect(fileInputColumns(t)!.filter((c) => OWNED.includes(c)), t).toEqual([])
  })
})

describe('the TS list equals gm_input_columns in the migration, both ways', () => {
  it('every WHEN line of the SQL function equals fileInputColumns for that type', () => {
    const sql = readFileSync(join(__dirname, '../../../supabase/migrations/20270128120000_gm_filing_core.sql'), 'utf8')
    const body = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.gm_input_columns'), sql.indexOf('COMMENT ON FUNCTION public.gm_input_columns'))
    const lines = [...body.matchAll(/WHEN '([a-z0-9_]+)' THEN ARRAY\[([^\]]*)\]/g)].map((m) => [m[1], [...m[2].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])] as const)
    expect(lines.map(([t]) => t).sort()).toEqual([...FILE_INPUT_TYPES].sort())
    for (const [t, cols] of lines) expect([...cols].sort(), t).toEqual([...fileInputColumns(t)!].sort())
  })
})

describe('the terminal-guard rule: the SQL twin in _gm_file_movement_core equals TERMINAL_FILABLE_MOVEMENT_TYPES', () => {
  // Catches (R1-B6): a type added to or dropped from the app's allow-list without the filing core, so the app lets a filing through that the database refuses (or the reverse).
  it('the types the core lets a permanently-out guard file are exactly the app allow-list', () => {
    const sql = readFileSync(join(__dirname, '../../../supabase/migrations/20270128120000_gm_filing_core.sql'), 'utf8')
    const m = /is_permanent_out_status\(v_status\)\s+AND v_type NOT IN \(([^)]*)\)/.exec(sql)
    expect(m, 'the terminal-guard check of the core was not found').not.toBeNull()
    const sqlTypes = [...m![1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])
    expect([...sqlTypes].sort()).toEqual([...TERMINAL_FILABLE_MOVEMENT_TYPES].sort())
  })
})

// ---- #2900 PR 6: gm_input_columns('submit', type), the key list of gm_submit_movement -------------------------------------------------------------------------------------------
const SUBMIT_SQL = readFileSync(join(__dirname, '../../../supabase/migrations/20270128150000_gm_submit_movement.sql'), 'utf8')

describe("gm_input_columns('submit'): every serialized submitMovement key is in the list", () => {
  // Catches a call site starting to send a key the list lacks: every supervisor filing of that type would fail 22023.
  for (const type of (ALL_MOVEMENT_TYPES as readonly string[]).filter((t) => t !== 'new_guard')) {
    it(`submitMovement's row for ${type} (parseMovementPayload + photo_urls + training_warning)`, () => {
      const parsed = parseMovementPayload(maximalFormData(type))
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
      if (!parsed.ok) return
      const row: Record<string, unknown> = { ...parsed.payload, photo_urls: [] }
      if (type === 'assignment_order') row.training_warning = Object.fromEntries(TRAINING_WARNING_KEYS.map((k) => [k, null]))
      const list = submitInputColumns(type)
      expect(list, `${type} must be submittable`).not.toBeNull()
      expect(Object.keys(row).filter((k) => !list!.includes(k)), `keys the call site sends that gm_input_columns('submit', '${type}') lacks`).toEqual([])
    })
  }

  it('new_guard and an unknown type have no submit list; ao_control_no and every owned column are in no list', () => {
    expect(submitInputColumns('new_guard')).toBeNull()
    expect(submitInputColumns('not_a_type')).toBeNull()
    for (const t of [...FILE_INPUT_TYPES.filter((x) => x !== 'new_guard'), 'request_back_to_duty']) {
      const l = submitInputColumns(t)!
      expect(l.filter((c) => OWNED.includes(c) || c === 'ao_control_no' || c.startsWith('ao_')), t).toEqual([])
    }
  })

  it('the TS list equals the SQL list: the request_back_to_duty literal, the ao_ filter and the new_guard refusal', () => {
    const m = /IF p_type = 'request_back_to_duty' THEN\s+RETURN ARRAY\[([^\]]*)\]/.exec(SUBMIT_SQL)
    expect(m, 'the RBTD list of the submit op was not found').not.toBeNull()
    const sqlRbtd = [...m![1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])
    expect([...sqlRbtd].sort()).toEqual([...submitInputColumns('request_back_to_duty')!].sort())
    expect(SUBMIT_SQL).toContain("IF p_type = 'new_guard' THEN\n      RETURN NULL;")
    expect(SUBMIT_SQL).toContain("WHERE left(c, 3) <> 'ao_'")
  })
})

describe('the supervisor type list: the SQL twin equals SUPERVISOR_FILABLE_MOVEMENT_TYPES', () => {
  // Catches a type added to or dropped from the app's allow-list without the database (a supervisor refused 42501 for a type the form offers, or let through one it hides).
  it('gm_supervisor_filable_type lists exactly the app allow-list', () => {
    const m = /FUNCTION public\.gm_supervisor_filable_type[\s\S]*?ARRAY\[([^\]]*)\]/.exec(SUBMIT_SQL)
    expect(m).not.toBeNull()
    const sqlTypes = [...m![1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])
    expect([...sqlTypes].sort()).toEqual([...SUPERVISOR_FILABLE_MOVEMENT_TYPES].sort())
  })

  it('the terminal-guard list of gm_submit_movement equals TERMINAL_FILABLE_MOVEMENT_TYPES', () => {
    const m = /is_permanent_out_status\(v_status\)\s+AND v_type NOT IN \(([^)]*)\)/.exec(SUBMIT_SQL)
    expect(m, 'the terminal-guard check of gm_submit_movement was not found').not.toBeNull()
    const sqlTypes = [...m![1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])
    expect([...sqlTypes].sort()).toEqual([...TERMINAL_FILABLE_MOVEMENT_TYPES].sort())
  })
})

describe('_gm_rbtd_discipline parity: the shared case table of the pgTAP file, checked against the TS functions', () => {
  // Catches the SQL count drifting from countRbtdViolations (a discipline case missed or invented): the same literal table is run through _gm_rbtd_discipline by
  // supabase/tests/gm_submit_movement.test.sql, so TS = table = SQL.
  const test = readFileSync(join(__dirname, '../../../supabase/tests/gm_submit_movement.test.sql'), 'utf8')
  const m = /\$cases\$([\s\S]*?)\$cases\$/.exec(test)
  type Case = { name: string; row: Record<string, unknown>; prior_awol: boolean; expect: { rbtd_violation_count: number; rbtd_is_discipline_case: boolean } }
  const cases: Case[] = m ? JSON.parse(m[1]) : []
  it('the table is found and covers the 3rd-day rule and prior AWOL', () => {
    expect(cases.length).toBeGreaterThanOrEqual(10)
    expect(cases.some((c) => c.prior_awol)).toBe(true)
  })
  for (const c of cases) {
    it(c.name, () => {
      const r = c.row
      const count = countRbtdViolations({
        textedSupv: r.rbtd_texted_supv === true,
        calledSupv: r.rbtd_called_supv === true,
        thirdDayActualCount: (r.rbtd_third_day_update_count as number | null | undefined) ?? 0,
        leaveDurationDays: rbtdLeaveDurationDays(r.rbtd_leave_start as string | undefined, r.rbtd_leave_end as string | undefined),
        leaveType: mapLeaveTypeForCompliance(r.rbtd_leave_type as string | undefined),
        proofPresented: r.rbtd_proof_presented_bool === true,
      })
      expect({ rbtd_violation_count: count, rbtd_is_discipline_case: count > 0 || c.prior_awol }).toEqual(c.expect)
    })
  }
})

describe('gm_submit_movement repeats app constants: each SQL literal equals its TS source', () => {
  const list = (re: RegExp, src = SUBMIT_SQL) => {
    const m = re.exec(src)
    expect(m, `${re} was not found`).not.toBeNull()
    return [...m![1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]).sort()
  }
  // Catches the app rules and the database rules drifting apart: a type the parser needs an end date for filed without one (or refused for no reason), or a cap that differs.
  it('REQUIRES_END and the paternity / maternity caps (R1-B4)', () => {
    expect(list(/v_requires_end constant text\[\] := ARRAY\[([^\]]*)\]/)).toEqual([...REQUIRES_END].sort())
    expect(Number(/v_paternity_max constant integer := (\d+);/.exec(SUBMIT_SQL)?.[1])).toBe(PATERNITY_LEAVE_MAX_DAYS)
    expect(Number(/v_maternity_max constant integer := (\d+);/.exec(SUBMIT_SQL)?.[1])).toBe(MATERNITY_LEAVE_MAX_DAYS)
  })
  // Catches the stored duplicate note differing from the one the app's other filing path writes (the review queue would show two sentences for one situation).
  it('the standard duplicate note equals DUP_AUTOFLAG_NOTES (R1-B6)', () => {
    expect(/v_dup_note constant text := '([^']*)';/.exec(SUBMIT_SQL)?.[1]).toBe(DUP_AUTOFLAG_NOTES)
  })
  // Catches a limit changed in the registry but not in the database (the supervisor path would keep the old quota).
  it('the movement_submit quota consumed in SQL equals RATE_LIMITS.movement_submit (R1-B7)', () => {
    const m = /consume_rate_limit\('movement_submit:user:' \|\| v_actor::text, (\d+), (\d+)\)/.exec(SUBMIT_SQL)
    expect(m, 'the quota call was not found').not.toBeNull()
    expect({ limit: Number(m![2]), windowSeconds: Number(m![1]) }).toEqual(RATE_LIMITS.movement_submit)
  })
  // Catches the active-leave rule living in two places again (the discipline count would be judged on another leave than the form shows): the form reads the ONE database function that
  // gm_submit_movement also calls (R2-B2, R3-F1), that function covers exactly the four leave types and its applied rules (R2-B1 leave, R3-B1 closer), and third-day rows count for the leave's own guard (R2-B3).
  it('the active-leave rule is one database function, read by the form and by gm_submit_movement (R1-B1, R2-B1, R2-B2, R3-B1, R3-F1)', () => {
    const form = readFileSync(join(__dirname, '../../../app/dashboard/admin/deployment/guard-movement/forms/RequestBackToDutyForm.tsx'), 'utf8')
    expect(list(/l\.movement_type IN \(([^)]*)\)/)).toEqual(['on_emergency_leave', 'on_maternity_leave', 'on_paternity_leave', 'on_sick_leave'])
    expect(SUBMIT_SQL).toContain("(l.review_status = 'acknowledged' OR (l.review_status = 'flagged' AND l.applied_to_status))")
    expect(SUBMIT_SQL).toContain("(c.review_status IN ('acknowledged', 'deployed') OR (c.review_status = 'flagged' AND c.applied_to_status))")
    expect(SUBMIT_SQL).toContain('v_leave := public.gm_rbtd_active_leave(v_guard)')
    expect(form).toContain(".rpc('gm_rbtd_active_leave'")
    expect(SUBMIT_SQL).toContain("u.parent_movement_id = (v_leave->>'id')::uuid AND u.guard_id = v_guard")
    expect(form).toMatch(/\.from\('leave_3rd_day_status'\)[^;]*\.eq\('parent_movement_id', \(leave as any\)\.id\)\s*\.eq\('guard_id', guard\.id\)/)
  })
})

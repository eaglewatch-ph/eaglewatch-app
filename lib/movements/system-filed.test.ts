import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import {
  KEEP_NON_SYSTEM_FILED_AOS_OR,
  LEAVE_SWEEP_NOTES_PREFIX,
  ROSTER_IMPORT_NOTES_PREFIX,
  RESIGNATION_SWEEP_NOTES_PREFIX,
  RESIGNATION_SWEEP_REFUSALS,
  SYSTEM_FILED_IMPORT_RETURN_REFUSAL,
  SYSTEM_FILED_RETURN_TYPES,
  autoFiledResignationRefusal,
  autoFiledResignationTargets,
  isAutoFiledResignation,
  resignationSweepRefusal,
  excludeSystemFiledAos,
  isSystemFiled,
  isSystemFiledAo,
  isSystemFiledImportReturn,
  systemFiledSource,
} from './system-filed'

const IMPORT_NOTES = 'Auto-filed by roster reseed — sheet moved status on_sick_leave → on_duty; sheet carries no dates'
const SWEEP_NOTES = 'Auto-filed: closes overdue on_sick_leave (due back 2026-10-01) - guard back on duty per roster import'

describe('system-filed predicates', () => {
  it('pins the contract constants', () => {
    expect(SYSTEM_ACTOR_ID).toBe('00000000-0000-0000-0000-0000000005a5')
    expect([...SYSTEM_FILED_RETURN_TYPES]).toEqual(['assignment_order', 'on_duty_borrowed'])
    expect(ROSTER_IMPORT_NOTES_PREFIX).toBe('Auto-filed by roster reseed')
    expect(LEAVE_SWEEP_NOTES_PREFIX).toBe('Auto-filed: closes overdue')
    expect(SYSTEM_FILED_IMPORT_RETURN_REFUSAL).toBe('Recorded by the roster import — correct the roster sheet instead.')
  })

  it('isSystemFiled keys on the system actor only', () => {
    expect(isSystemFiled({ submitted_by: SYSTEM_ACTOR_ID })).toBe(true)
    expect(isSystemFiled({ submitted_by: 'user-1' })).toBe(false)
    expect(isSystemFiled({ submitted_by: null })).toBe(false)
    expect(isSystemFiled({})).toBe(false)
  })

  it('isSystemFiledAo needs the system actor AND an AO/borrowed type', () => {
    expect(isSystemFiledAo({ submitted_by: SYSTEM_ACTOR_ID, movement_type: 'assignment_order' })).toBe(true)
    expect(isSystemFiledAo({ submitted_by: SYSTEM_ACTOR_ID, movement_type: 'on_duty_borrowed' })).toBe(true)
    // the import's / AWOL cron's OUT-movements are system-filed but not AOs
    expect(isSystemFiledAo({ submitted_by: SYSTEM_ACTOR_ID, movement_type: 'on_sick_leave' })).toBe(false)
    expect(isSystemFiledAo({ submitted_by: SYSTEM_ACTOR_ID, movement_type: 'awol_unverified' })).toBe(false)
    expect(isSystemFiledAo({ submitted_by: SYSTEM_ACTOR_ID })).toBe(false)
    // a person's AO is never system-filed
    expect(isSystemFiledAo({ submitted_by: 'user-1', movement_type: 'assignment_order' })).toBe(false)
    expect(isSystemFiledAo({ submitted_by: null, movement_type: 'assignment_order' })).toBe(false)
  })

  it('systemFiledSource tells the import, the sweep and other system rows apart', () => {
    expect(systemFiledSource({ submitted_by: SYSTEM_ACTOR_ID, notes: IMPORT_NOTES })).toBe('roster_import')
    expect(systemFiledSource({ submitted_by: SYSTEM_ACTOR_ID, notes: SWEEP_NOTES })).toBe('leave_sweep')
    expect(systemFiledSource({ submitted_by: SYSTEM_ACTOR_ID, notes: 'AWOL auto-flip' })).toBe('system')
    expect(systemFiledSource({ submitted_by: SYSTEM_ACTOR_ID, notes: null })).toBe('system')
    expect(systemFiledSource({ submitted_by: SYSTEM_ACTOR_ID })).toBe('system')
  })

  it('systemFiledSource is null for a person, even one who types the import prefix into a note', () => {
    expect(systemFiledSource({ submitted_by: 'user-1', notes: IMPORT_NOTES })).toBeNull()
    expect(systemFiledSource({ submitted_by: null, notes: SWEEP_NOTES })).toBeNull()
    expect(systemFiledSource({ notes: IMPORT_NOTES })).toBeNull()
  })

  it('the prefix must START the notes (a mention later in the text does not count)', () => {
    expect(systemFiledSource({ submitted_by: SYSTEM_ACTOR_ID, notes: `see: ${IMPORT_NOTES}` })).toBe('system')
  })

  it('isSystemFiledImportReturn: import notes + AO/borrowed type + system actor, all three', () => {
    const base = { submitted_by: SYSTEM_ACTOR_ID, notes: IMPORT_NOTES }
    expect(isSystemFiledImportReturn({ ...base, movement_type: 'assignment_order' })).toBe(true)
    expect(isSystemFiledImportReturn({ ...base, movement_type: 'on_duty_borrowed' })).toBe(true)
    // the import's OUT-movements carry the prefix but are not returns
    expect(isSystemFiledImportReturn({ ...base, movement_type: 'on_sick_leave' })).toBe(false)
    expect(isSystemFiledImportReturn({ ...base, movement_type: 'awol_unverified' })).toBe(false)
    // the sweep's AO is system-filed but is NOT an import return (it is a real, editable order)
    expect(isSystemFiledImportReturn({ submitted_by: SYSTEM_ACTOR_ID, notes: SWEEP_NOTES, movement_type: 'assignment_order' })).toBe(false)
    // a person typing the prefix never trips it
    expect(isSystemFiledImportReturn({ submitted_by: 'user-1', notes: IMPORT_NOTES, movement_type: 'assignment_order' })).toBe(false)
    expect(isSystemFiledImportReturn({ submitted_by: SYSTEM_ACTOR_ID, notes: IMPORT_NOTES })).toBe(false)
  })
})

// ── excludeSystemFiledAos ────────────────────────────────────────────────────

/** Evaluate a PostgREST `or` list (the three operator shapes this helper emits) the way Postgres
 *  does, INCLUDING SQL three-valued logic: a comparison with NULL is NULL, which is not true.
 *  Splitting on commas is safe only outside the `in.(…)` list, so protect that first. */
function evalOr(filter: string, row: Record<string, string | null>): boolean {
  const protectedFilter = filter.replace(/\(([^)]*)\)/g, (m) => m.replace(/,/g, '\u0000'))
  return protectedFilter.split(',').some((cond) => {
    const [col, ...rest] = cond.split('.')
    const value = row[col]
    const op = rest.join('.')
    if (op === 'is.null') return value === null
    if (op.startsWith('neq.')) return value !== null && value !== op.slice(4)
    if (op.startsWith('not.in.(')) {
      const list = op.slice('not.in.('.length, -1).split('\u0000')
      return value !== null && !list.includes(value)
    }
    throw new Error(`unsupported condition: ${cond}`)
  })
}

const ROWS = {
  systemAo: { submitted_by: SYSTEM_ACTOR_ID, movement_type: 'assignment_order' },
  systemBorrowed: { submitted_by: SYSTEM_ACTOR_ID, movement_type: 'on_duty_borrowed' },
  systemLeave: { submitted_by: SYSTEM_ACTOR_ID, movement_type: 'on_sick_leave' },
  humanAo: { submitted_by: 'user-1', movement_type: 'assignment_order' },
  humanBorrowed: { submitted_by: 'user-2', movement_type: 'on_duty_borrowed' },
  nullSubmitterAo: { submitted_by: null, movement_type: 'assignment_order' },
  nullSubmitterBorrowed: { submitted_by: null, movement_type: 'on_duty_borrowed' },
}

describe('excludeSystemFiledAos', () => {
  it('appends the filter as ONE .or() and returns the same builder for further chaining', () => {
    const calls: string[] = []
    const q = { or(f: string) { calls.push(f); return q } }
    expect(excludeSystemFiledAos(q)).toBe(q)
    expect(calls).toEqual([KEEP_NON_SYSTEM_FILED_AOS_OR])
  })

  it('drops system-actor AO and borrowed rows, keeps everything else', () => {
    const kept = Object.entries(ROWS)
      .filter(([, row]) => evalOr(KEEP_NON_SYSTEM_FILED_AOS_OR, row))
      .map(([name]) => name)
    expect(kept).toEqual(['systemLeave', 'humanAo', 'humanBorrowed', 'nullSubmitterAo', 'nullSubmitterBorrowed'])
  })

  it('KEEPS a NULL submitted_by (a bare neq would drop it under SQL NULL semantics)', () => {
    expect(evalOr(KEEP_NON_SYSTEM_FILED_AOS_OR, ROWS.nullSubmitterAo)).toBe(true)
    // the naive filter: submitted_by <> actor AND-less, NULL-blind
    expect(evalOr(`submitted_by.neq.${SYSTEM_ACTOR_ID}`, ROWS.nullSubmitterAo)).toBe(false)
  })

  it('agrees with isSystemFiledAo on every fixture row (client and query predicates cannot drift)', () => {
    for (const row of Object.values(ROWS)) {
      expect(evalOr(KEEP_NON_SYSTEM_FILED_AOS_OR, row)).toBe(!isSystemFiledAo(row))
    }
  })

  it('emits the exact PostgREST shape (not.in list inside the or group)', () => {
    expect(KEEP_NON_SYSTEM_FILED_AOS_OR).toBe(
      'submitted_by.is.null,submitted_by.neq.00000000-0000-0000-0000-0000000005a5,' +
        'movement_type.not.in.(assignment_order,on_duty_borrowed)',
    )
  })
})

// ── The nightly Resignation run's rows (#2607 ruling f) ───────────────────────────────────────────────────────────────
const RUN_NOTES = 'Auto-filed: last working day passed (11 Dec 2026) with no Resignation movement. From the resignation letter; Discipline or Deployment to acknowledge.'
describe('auto-filed Resignation (the nightly run)', () => {
  it('is keyed on the system actor + the run prefix + the resigned type; a person who types the same note is never matched', () => {
    expect(systemFiledSource({ submitted_by: SYSTEM_ACTOR_ID, notes: RUN_NOTES })).toBe('resignation_sweep')
    expect(isAutoFiledResignation({ submitted_by: SYSTEM_ACTOR_ID, notes: RUN_NOTES, movement_type: 'resigned' })).toBe(true)
    expect(systemFiledSource({ submitted_by: 'user-1', notes: RUN_NOTES })).toBeNull()
    expect(isAutoFiledResignation({ submitted_by: 'user-1', notes: RUN_NOTES, movement_type: 'resigned' })).toBe(false)
    expect(isAutoFiledResignation({ submitted_by: SYSTEM_ACTOR_ID, notes: RUN_NOTES, movement_type: 'dismissed' })).toBe(false)
    expect(isAutoFiledResignation({ submitted_by: SYSTEM_ACTOR_ID, notes: 'AWOL auto-flip', movement_type: 'resigned' })).toBe(false)
  })

  it('offers only Acknowledge / Cancel (and Reset to pending from needs review) and nothing at all to a viewer who may not act', () => {
    expect(autoFiledResignationTargets('pending', true)).toEqual(['acknowledged', 'cancelled'])
    expect(autoFiledResignationTargets('needs_review', true)).toEqual(['acknowledged', 'cancelled', 'pending'])
    expect(autoFiledResignationTargets('acknowledged', true)).toEqual(['cancelled'])
    for (const from of ['pending', 'needs_review', 'acknowledged', 'flagged', 'cancelled', 'withdrawn']) {
      expect(autoFiledResignationTargets(from, false)).toEqual([])
      expect(autoFiledResignationTargets(from, true)).not.toContain('flagged')
      expect(autoFiledResignationTargets(from, true)).not.toContain('withdrawn')
    }
    expect(autoFiledResignationTargets('flagged', true)).toEqual([])
  })

  it('refuses with the fixed text: the actor text for a viewer who may not act, the locked text for a move that does not exist (Flag, Undo, Withdraw)', () => {
    expect(autoFiledResignationRefusal('pending', 'acknowledged', true)).toBeNull()
    expect(autoFiledResignationRefusal('pending', 'acknowledged', false)).toBe(RESIGNATION_SWEEP_REFUSALS.resignation_sweep_actor)
    expect(autoFiledResignationRefusal('pending', 'flagged', true)).toBe(RESIGNATION_SWEEP_REFUSALS.resignation_sweep_row_locked)
    expect(autoFiledResignationRefusal('acknowledged', 'pending', true)).toBe(RESIGNATION_SWEEP_REFUSALS.resignation_sweep_row_locked)
    expect(autoFiledResignationRefusal('pending', 'withdrawn', true)).toBe(RESIGNATION_SWEEP_REFUSALS.resignation_sweep_row_locked)
  })

  it('maps the row guard\'s five keys to the fixed texts, and any other database text to null', () => {
    for (const [key, text] of Object.entries(RESIGNATION_SWEEP_REFUSALS)) {
      expect(resignationSweepRefusal({ message: `${key}: whatever the database said` })).toBe(text)
    }
    expect(resignationSweepRefusal({ message: 'permission denied for table x' })).toBeNull()
    expect(resignationSweepRefusal({ message: 5 })).toBeNull()
    expect(resignationSweepRefusal(null)).toBeNull()
  })

  // Source pin: the app's constants and the database's texts are one string. A reworded migration text (or constant) would show the user a message
  // the database never raises, or leave the notes marker the row guard keys on out of step with the run that writes it.
  it('the run migration writes the notes prefix and the row guard migration raises each refusal text', () => {
    const run = readFileSync('supabase/migrations/20270114100300_resignation_overdue_movement.sql', 'utf8')
    const guard = readFileSync('supabase/migrations/20270114100400_resignation_sweep_row_guard.sql', 'utf8')
    expect(run).toContain(RESIGNATION_SWEEP_NOTES_PREFIX)
    expect(guard).toContain(RESIGNATION_SWEEP_NOTES_PREFIX)
    for (const [key, text] of Object.entries(RESIGNATION_SWEEP_REFUSALS)) {
      expect(guard).toContain(`${key}: ${text.replace(/'/g, "''")}`)
    }
  })
})

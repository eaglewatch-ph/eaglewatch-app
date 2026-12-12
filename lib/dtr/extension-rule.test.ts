// lib/dtr/extension-rule.test.ts
//
// `dtr_entries.is_extension` ("Rule C") lives only in SQL — there is no TS
// consumer that recomputes it, so a normal unit test has nothing to call.
// What CAN rot is the migration itself: someone re-tunes a threshold, or
// hand-inlines the rule into a caller instead of calling the shared function,
// and the two writers silently disagree with the backfill.
//
// So this test parses the migration and asserts the structural invariants that
// keep the rule single-sourced. Same approach as
// lib/experience/undated-exit-parity.test.ts.
//
// Rule C (docs/runbooks/extension-signals.md):
//   is_extension = (hours_rendered > prescribed)
//               OR (time_out > duty_end + 15 min
//                   AND (time_out - time_in) - hours_rendered <= 2h)
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATION = join(
  process.cwd(), 'supabase/migrations/20260727180000_dtr_extension_rule_c.sql',
)

/** Slice out one CREATE OR REPLACE FUNCTION body by name. */
function fnBody(sql: string, name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}`)
  expect(start, `migration has no public.${name}`).toBeGreaterThan(-1)
  const next = sql.indexOf('CREATE OR REPLACE FUNCTION public.', start + 1)
  return sql.slice(start, next === -1 ? undefined : next)
}

describe('is_extension Rule C — migration invariants', () => {
  const sql = readFileSync(MIGRATION, 'utf8')

  describe('dtr_is_extension() — the one copy of the rule', () => {
    const rule = fnBody(sql, 'dtr_is_extension')

    it('has the hours arm: hours_rendered > prescribed', () => {
      expect(rule).toContain('COALESCE(p_hours_rendered > p_prescribed, false)')
    })

    it('has the clock arm gated on a 15-minute grace', () => {
      expect(rule).toMatch(/p_time_out > p_duty_end \+ INTERVAL '15 minutes'/)
    })

    it('has the plausibility gate with a 2-hour ceiling', () => {
      expect(rule).toMatch(
        /\(p_time_out - p_time_in\) - \(p_hours_rendered \* INTERVAL '1 hour'\)\s*<= INTERVAL '2 hours'/,
      )
    })

    it('abstains from the plausibility gate when the span is unmeasurable', () => {
      // A missing Start (or missing declared hours) must not silently drop the
      // clock arm — we cannot disprove the clock, so it stands.
      expect(rule).toContain('p_time_in IS NULL')
      expect(rule).toContain('OR p_hours_rendered IS NULL')
    })

    it('is the ONLY place the two thresholds appear', () => {
      const rest = sql.split(rule).join('')
      expect(rest, "'15 minutes' leaked outside dtr_is_extension()").not.toContain("INTERVAL '15 minutes'")
      expect(rest, "'2 hours' leaked outside dtr_is_extension()").not.toContain("INTERVAL '2 hours'")
    })

    it('is IMMUTABLE — a pure function of its arguments', () => {
      expect(rule).toMatch(/\bIMMUTABLE\b/)
    })
  })

  describe('apply_soundoff_to_dtr() — both write paths call the shared rule', () => {
    const trigger = fnBody(sql, 'apply_soundoff_to_dtr')

    it('never inlines a bare time_out > duty_end comparison', () => {
      // The old rule. If this reappears, a caller has forked the logic.
      expect(trigger).not.toMatch(/p_submitted_at > v_end_ts/)
    })

    it('computes the flag via dtr_is_extension in both branches', () => {
      const calls = trigger.match(/public\.dtr_is_extension\(/g) ?? []
      expect(calls.length, 'expected one call in VALUES and one in DO UPDATE').toBe(2)
    })

    it('no longer copies EXCLUDED.is_extension on conflict', () => {
      // EXCLUDED is computed from the VALUES list, which cannot see the
      // existing row's time_in — so the plausibility gate would never fire on
      // the (overwhelmingly common) End-after-Start path.
      expect(trigger).not.toMatch(/is_extension\s*=\s*EXCLUDED\.is_extension/)
    })

    it('passes the EXISTING row time_in on the conflict path', () => {
      expect(trigger).toMatch(
        /is_extension\s*=\s*public\.dtr_is_extension\(\s*EXCLUDED\.hours_rendered,\s*v_prescribed,\s*public\.dtr_entries\.time_in,/,
      )
    })

    it('leaves is_undertime on the prescribed-hours rule', () => {
      expect(trigger).toMatch(/p_hours_rendered < v_prescribed/)
      expect(trigger).toMatch(/is_undertime\s*=\s*EXCLUDED\.is_undertime/)
    })
  })

  describe('backfill', () => {
    it('reuses the shared rule rather than restating it', () => {
      expect(sql).toContain('SET is_extension = public.dtr_row_is_extension(d)')
    })

    it('skips manually-edited cells (they are frozen against re-derivation)', () => {
      expect(sql).toMatch(/WHERE d\.manually_edited_at IS NULL/)
    })

    it('only touches rows whose flag actually changes', () => {
      expect(sql).toContain('d.is_extension IS DISTINCT FROM public.dtr_row_is_extension(d)')
    })

    it('does a single deduped recompute_dtr_flags pass', () => {
      expect(sql).toContain('DISABLE TRIGGER trg_dtr_recompute_flags')
      expect(sql).toContain('ENABLE TRIGGER trg_dtr_recompute_flags')
      expect(sql).toMatch(/SELECT DISTINCT detachment_id, work_date/)
      expect(sql).toContain('PERFORM public.recompute_dtr_flags(r.detachment_id, r.work_date)')
    })

    it('re-enables the trigger before recomputing, so it cannot be left off', () => {
      expect(sql.indexOf('ENABLE TRIGGER')).toBeLessThan(sql.indexOf('PERFORM public.recompute_dtr_flags'))
    })

    it('preserves confirmations', () => {
      // The trigger nulls confirmed_by/at on write; the backfill must not —
      // a display-flag change is not a reason to void a sign-off.
      const backfill = sql.slice(sql.indexOf('DO $$'))
      expect(backfill).not.toContain('confirmed_by')
      expect(backfill).not.toContain('confirmed_at')
    })
  })

  describe('dtr_row_is_extension() — not-a-worked-cell guards', () => {
    const row = fnBody(sql, 'dtr_row_is_extension')

    it('never flags a non-present, time_out-less, or detachment-less cell', () => {
      expect(row).toMatch(/d\.status <> 'present'\s+THEN false/)
      expect(row).toMatch(/d\.time_out IS NULL\s+THEN false/)
      expect(row).toMatch(/d\.detachment_id IS NULL THEN false/)
    })

    it('resolves prescribed hours from IDOF, not detachments.ds_count', () => {
      expect(row).toContain('public.prescribed_hours_for_shift(')
      expect(row).not.toMatch(/ds_count|ns_count/)
    })
  })
})

describe('apply_soundoff_to_dtr() restated in 20261008190000 keeps Rule C wiring', () => {
  const sql2 = readFileSync(
    join(process.cwd(), 'supabase/migrations/20261008190000_dar_source_of_truth.sql'), 'utf8')
  const fn = fnBody(sql2, 'apply_soundoff_to_dtr')

  it('still calls dtr_is_extension exactly twice', () => {
    expect((fn.match(/public\.dtr_is_extension\(/g) ?? []).length).toBe(2)
  })
  it('still passes the EXISTING row time_in on the conflict path', () => {
    expect(fn).toMatch(
      /is_extension\s*=\s*public\.dtr_is_extension\(\s*EXCLUDED\.hours_rendered,\s*v_prescribed,\s*public\.dtr_entries\.time_in,/)
  })
  it('refuses DAR-owned cells in all three upserts', () => {
    expect(fn.match(/NOT public\.dar_owns_hours\(public\.dtr_entries\.detachment_id, public\.dtr_entries\.work_date\)/g)?.length).toBe(3)
  })
})

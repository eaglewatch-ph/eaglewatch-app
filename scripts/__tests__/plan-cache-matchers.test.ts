// Unit test for the plan-cache pin guard's matchers
// (`scripts/lib/plan-cache-matchers.mjs`, used by `npm run lint:plan-cache`).
//
// **Why this file exists: this guard's bugs are silent by construction, twice
// over.** The thing it protects is itself invisible — losing `SET
// plan_cache_mode` produces no error, no warning and no wrong answer, just a
// ~15x slowdown on the sixth call of a pooled connection, in production only.
// And the guard's own failure mode is the one every guard in scripts/ shares: a
// matcher that never manages to see a `SET` derives an EMPTY pinned family and
// then prints the same "plan-cache pin guard: OK" as one that read every
// migration in the repo. So the assertions below are dominated by NEGATIVES:
// what must NOT be read as DDL, what must NOT count as a pin, and what must NOT
// satisfy the mandatory opt-out reason.
//
// THE FIXTURE PAIR. Nearly every rule here is asserted twice — once with the
// pin present and once with the same fixture and the pin DELETED (not commented
// out; a commented marker still matches raw text). Identical output on both
// halves would mean the matcher cannot see this syntax at all, and the
// `family` assertion is the control proving the ordinary spelling IS seen.
//
// THE WHOLE-HISTORY CONTROL lives outside this file, and it was run against the
// real corpus on 2026-09-08:
//
//   main       810 migrations, 419 function definitions, 2 pinned
//              (uir_stats, uir_stats_base)
//   ci-stats   814 migrations, 424 function definitions, 3 pinned
//              (+ ci_stats)
//
// Three numbers, all of which matter. A matcher blind to `CREATE FUNCTION`
// reports 0 definitions; one blind to `SET` reports 0 pinned; one reading
// string literals and dollar-quoted bodies as DDL reports far more than 419.
// Deleting the two `alter function … set plan_cache_mode` lines from
// 20260907230000 turns the real corpus RED with the blindness finding, naming
// both functions — that arm was run, and restored byte-identical.
//
// Re-run 2026-09-30 when EXECUTEd live-body edits became visible: 891
// migrations, 494 → 511 definitions (the 11 stats rebuilds + 6 grant probes),
// 3 pinned, still green. Deleting the pin from 20260930120000 ($head$ spelling)
// and from 20260918150000 (concatenated spelling) each turned it red.

import { describe, it, expect } from 'vitest'
import {
  KNOWN_CLIFF_FUNCTIONS,
  codeText,
  optOuts,
  findSetOptions,
  findResetOptions,
  parseMigrationEvents,
  replayProconfig,
  analyzeMigrations,
} from '../lib/plan-cache-matchers.mjs'

/** The shape the repo actually ships: pin in the definition. */
const PINNED = `create or replace function public.widget_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'
as $fn$
begin
  return '{}'::jsonb;
end
$fn$;`

/** The same definition with the pin DELETED — the bug this guard exists for. */
const UNPINNED = `create or replace function public.widget_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
as $fn$
begin
  return '{}'::jsonb;
end
$fn$;`

const file = (name: string, sql: string) => ({ file: name, sql })

describe('the rule — a later replace may not drop the pin', () => {
  it('flags a replace that drops plan_cache_mode', () => {
    const { problems } = analyzeMigrations([
      file('20260101000000_a.sql', PINNED),
      file('20260102000000_b.sql', UNPINNED),
    ])
    expect(problems).toHaveLength(1)
    expect(problems[0].file).toBe('20260102000000_b.sql')
    expect(problems[0].fn).toBe('widget_stats')
    expect(problems[0].kind).toBe('dropped-set')
    expect(problems[0].reason).toContain('drops `SET plan_cache_mode`')
  })

  // The control for the assertion above. Same two files, same order, pin
  // present in both — if this were also flagged the guard would be red on
  // everything, and if the one above were also clean it would be red on
  // nothing. Both halves have to move.
  it('passes when the replace carries the pin forward', () => {
    const { problems, family } = analyzeMigrations([
      file('20260101000000_a.sql', PINNED),
      file('20260102000000_b.sql', PINNED),
    ])
    expect(problems).toEqual([])
    expect(family).toContain('widget_stats')
  })

  it('grandfathers every definition older than the first pin', () => {
    // Two unpinned creates, THEN the pin. Nothing to drop yet, so nothing to
    // report — which is why this guard needs no BASELINE constant to fall
    // stale, unlike check-new-table-grants.mjs.
    const { problems } = analyzeMigrations([
      file('20260101000000_a.sql', UNPINNED),
      file('20260102000000_b.sql', UNPINNED),
      file('20260103000000_c.sql', PINNED),
    ])
    expect(problems).toEqual([])
  })

  it('also flags a replace that drops search_path but keeps the pin', () => {
    // Same proconfig array, same replace, same silence — and losing search_path
    // is a security change smuggled in by a performance one.
    const dropsPath = PINNED.replace('  set search_path = public\n', '')
    const { problems } = analyzeMigrations([
      file('20260101000000_a.sql', PINNED),
      file('20260102000000_b.sql', dropsPath),
    ])
    expect(problems).toHaveLength(1)
    expect(problems[0].reason).toContain('drops `SET search_path`')
  })

  it('accepts an ALTER later in the SAME file that puts the option back', () => {
    // Migrations run in a transaction, so the file as a whole never leaves the
    // function unpinned. Accepted — and the finding text still steers to the
    // definition form, because the alter form is what leaves the NEXT author's
    // replace unprotected.
    const remediated = `${UNPINNED}\nalter function public.widget_stats(jsonb) set plan_cache_mode = 'force_custom_plan';`
    const { problems } = analyzeMigrations([
      file('20260101000000_a.sql', PINNED),
      file('20260102000000_b.sql', remediated),
    ])
    expect(problems).toEqual([])
  })

  it('does NOT accept an alter that lands in a LATER file', () => {
    // The negative half of the rule above. A cross-file alter leaves prod
    // correct in the end but the repository wrong in between, and the two
    // migrations can be applied separately — which is exactly how ci_stats came
    // to run unpinned on prod for days.
    const { problems } = analyzeMigrations([
      file('20260101000000_a.sql', PINNED),
      file('20260102000000_b.sql', UNPINNED),
      file('20260103000000_c.sql', `alter function public.widget_stats(jsonb) set plan_cache_mode = 'force_custom_plan';`),
    ])
    expect(problems).toHaveLength(1)
    expect(problems[0].file).toBe('20260102000000_b.sql')
  })

  it('forgets a function that was DROPped, so its recreate is not a drop', () => {
    const { problems } = analyzeMigrations([
      file('20260101000000_a.sql', PINNED),
      file('20260102000000_b.sql', 'drop function public.widget_stats(jsonb);'),
      file('20260103000000_c.sql', UNPINNED),
    ])
    // Nothing to report: the drop forgot the state, so the recreate has no
    // predecessor to be measured against. That is a real hole in the drop rule,
    // and it is why the anti-blindness control reads the FINAL state rather
    // than "was it ever pinned" — on a MEASURED function this same corpus is
    // red, which the control's own test asserts.
    expect(problems).toEqual([])
  })

  it('sorts the corpus itself, so an unsorted caller cannot invent a violation', () => {
    const { problems } = analyzeMigrations([
      file('20260102000000_b.sql', PINNED),
      file('20260101000000_a.sql', UNPINNED),
    ])
    expect(problems).toEqual([])
  })
})

describe('ALTER FUNCTION — the merge/reset semantics Postgres actually has', () => {
  it('an alter MERGES into proconfig rather than replacing it', () => {
    const { state } = replayProconfig([
      file('20260101000000_a.sql', UNPINNED),
      file('20260102000000_b.sql', `alter function public.widget_stats(jsonb) set plan_cache_mode = 'force_custom_plan';`),
    ])
    expect([...state.get('widget_stats')].sort()).toEqual(['plan_cache_mode', 'search_path'])
  })

  it('RESET removes one option and RESET ALL clears them', () => {
    const one = replayProconfig([
      file('20260101000000_a.sql', PINNED),
      file('20260102000000_b.sql', 'alter function public.widget_stats(jsonb) reset plan_cache_mode;'),
    ])
    expect([...one.state.get('widget_stats')]).toEqual(['search_path'])

    const all = replayProconfig([
      file('20260101000000_a.sql', PINNED),
      file('20260102000000_b.sql', 'alter function public.widget_stats(jsonb) reset all;'),
    ])
    expect([...all.state.get('widget_stats')]).toEqual([])
  })
})

describe('what must NOT be read as SQL', () => {
  it('ignores DDL that is only mentioned in a comment', () => {
    const sql = `-- 20260102000000_note.sql
-- A create or replace function public.widget_stats(p jsonb) with no pin would be a
-- bug, which is why this comment exists. It is not DDL.
select 1;`
    expect(parseMigrationEvents(sql)).toEqual([])
    expect(analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_n.sql', sql)]).problems).toEqual([])
  })

  it('ignores DDL that is only mentioned inside a dollar-quoted body', () => {
    // check-view-invoker.mjs once had the opposite bug: its comment stripper
    // left dollar-quoted bodies verbatim, so prose inside a DO block was matched
    // as a real statement (it failed 20260908010000, which contains no view DDL
    // at all) — fixed in #1073 by recursing into bodies. This guard blanks bodies
    // before any structural match, and reads an EXECUTEd header only when it
    // follows `execute` directly (see the live-body describe below), so prose in
    // a comment or a `raise` string still cannot register.
    const sql = `do $$
begin
  -- create or replace function public.widget_stats(p jsonb) -- prose, not DDL
  raise notice 'create or replace function public.widget_stats';
end $$;`
    expect(parseMigrationEvents(sql)).toEqual([])
  })

  it('ignores a SET that only appears inside a string literal', () => {
    const sql = `${UNPINNED}
comment on function public.widget_stats(jsonb) is
  'Historically this carried set plan_cache_mode = force_custom_plan.';`
    const { state } = replayProconfig([file('20260101000000_a.sql', sql)])
    expect([...state.get('widget_stats')]).toEqual(['search_path'])
  })

  it('does not read a plpgsql body as a second function definition', () => {
    // 419 definitions across the real corpus is the number this protects; a
    // matcher reading bodies reports far more.
    const events = parseMigrationEvents(PINNED)
    expect(events.filter((e) => e.kind === 'create')).toHaveLength(1)
  })
})

describe('the SET spellings that must all register', () => {
  // A matcher that reads only `SET x = v` reports a correctly pinned function
  // as unpinned. That is a FALSE RED on correct SQL, which destroys the
  // delete-and-restore control just as badly as a false green.
  it('reads =, TO and FROM CURRENT', () => {
    const names = (s: string) => findSetOptions(s).map((o) => o.name)
    expect(names(`set plan_cache_mode = 'force_custom_plan'`)).toEqual(['plan_cache_mode'])
    expect(names(`set plan_cache_mode to 'force_custom_plan'`)).toEqual(['plan_cache_mode'])
    expect(names(`set plan_cache_mode from current`)).toEqual(['plan_cache_mode'])
  })

  it('lowercases the option name, so SET Plan_Cache_Mode still counts', () => {
    const upper = PINNED.replace('set plan_cache_mode', 'SET Plan_Cache_Mode')
    const { family } = analyzeMigrations([file('20260101000000_a.sql', upper)])
    expect(family).toContain('widget_stats')
  })

  it('recovers the value when the loose text is supplied', () => {
    const strict = codeText(`set plan_cache_mode = 'force_custom_plan'`)
    // Value comes from the LOOSE reading; the strict one has the literal blanked.
    expect(findSetOptions(strict, `set plan_cache_mode = 'force_custom_plan'`)[0].value).toBe('force_custom_plan')
  })

  it('reads RESET ALL and RESET <option>', () => {
    expect(findResetOptions('alter function f(jsonb) reset all;')).toEqual(['all'])
    expect(findResetOptions('alter function f(jsonb) reset plan_cache_mode;')).toEqual(['plan_cache_mode'])
  })
})

describe('the opt-out marker', () => {
  const withMarker = (marker: string) =>
    analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_b.sql', `${marker}\n${UNPINNED}`)]).problems

  it('accepts a marker that carries a reason', () => {
    expect(withMarker('-- plan-cache-ok: widget_stats — measured clean under a generic plan')).toEqual([])
  })

  it('accepts an em dash, en dash, hyphen or colon separator', () => {
    for (const sep of ['—', '–', '-', ':']) {
      expect(withMarker(`-- plan-cache-ok: widget_stats ${sep} a reason`)).toEqual([])
    }
  })

  // 🚨 THE FAIL-OPEN THIS GUARD WAS MEASURED WITH. With `\s*` between the
  // function name and the separator, the search runs past the end of the line
  // and the NEXT COMMENT'S OWN `--` supplies both the separator and the
  // non-space character the mandatory reason is checked with. Every migration
  // in this repo has a comment on the following line, so the reason was not
  // mandatory at all. Both sibling guards carried the same bug and were fixed
  // in the same commit.
  it('REJECTS a reasonless marker followed by another comment line', () => {
    expect(withMarker('-- plan-cache-ok: widget_stats\n-- the next comment must not be read as the reason')).toHaveLength(1)
  })

  it('REJECTS a reasonless marker at the end of the file', () => {
    expect(withMarker('-- plan-cache-ok: widget_stats')).toHaveLength(1)
  })

  it('REJECTS a block-comment marker whose only "reason" is the terminator', () => {
    // The #1041 lesson, inherited from both siblings.
    expect(optOuts('/* plan-cache-ok: widget_stats — */').has('widget_stats')).toBe(false)
    expect(optOuts('/* plan-cache-ok: widget_stats — a real reason */').has('widget_stats')).toBe(true)
  })

  it('does not let a marker for one function excuse another', () => {
    expect(withMarker('-- plan-cache-ok: some_other_function — not this one')).toHaveLength(1)
  })
})

// Everything above deliberately uses a made-up `widget_stats` so that each rule
// is tested ALONE. These use the real names, because the control below is the
// only rule that keys on them.
const UIR_PINNED = PINNED.replace(/widget_stats/g, 'uir_stats')
const UIR_UNPINNED = UNPINNED.replace(/widget_stats/g, 'uir_stats')

describe('the anti-blindness control', () => {
  // Without this, a matcher that stops seeing `SET plan_cache_mode` derives an
  // empty family, finds no violations because nothing is in the family, and
  // prints a clean run over every migration in the repo. That is the failure
  // shape every guard in scripts/ has shipped at least once.
  it('fails when a measured function is present but ends with no pin', () => {
    const { problems } = analyzeMigrations([file('20260101000000_a.sql', UIR_UNPINNED)])
    expect(problems).toHaveLength(1)
    expect(problems[0].kind).toBe('blind')
    expect(problems[0].fn).toBe('uir_stats')
    expect(problems[0].reason).toContain('gone blind')
  })

  // The other half of the pair: the SAME fixture with the pin restored. If both
  // halves were clean the control could never fire; if both were red it would
  // fire on correct migrations. This is what proves the ordinary spelling is
  // actually seen.
  it('passes on the same fixture with the pin present', () => {
    const { problems, pinned } = analyzeMigrations([file('20260101000000_a.sql', UIR_PINNED)])
    expect(problems).toEqual([])
    expect(pinned).toContain('uir_stats')
  })

  it('fires even when the drop rule cannot — DROP FUNCTION then recreate', () => {
    // 🚨 The hole the `family`-based version of this control had: a drop forgets
    // the state, so the recreate has no predecessor to be measured against and
    // the drop rule reports nothing. The function is still genuinely unpinned.
    const { problems } = analyzeMigrations([
      file('20260101000000_a.sql', UIR_PINNED),
      file('20260102000000_b.sql', 'drop function public.uir_stats(jsonb);'),
      file('20260103000000_c.sql', UIR_UNPINNED),
    ])
    expect(problems.map((p) => p.kind)).toEqual(['blind'])
  })

  it('fires even when the drop is opted out of — an opt-out is not an exemption here', () => {
    // The in-place marker suppresses the per-migration finding, not the fact
    // that a MEASURED function ends up unpinned. Taking it off
    // KNOWN_CLIFF_FUNCTIONS is the deliberate act, and the message says so.
    const opted = `-- plan-cache-ok: uir_stats — deliberately unpinned\n${UIR_UNPINNED}`
    const { problems } = analyzeMigrations([
      file('20260101000000_a.sql', UIR_PINNED),
      file('20260102000000_b.sql', opted),
    ])
    expect(problems.map((p) => p.kind)).toEqual(['blind'])
  })

  it('stays silent about a function this branch does not contain', () => {
    // ci_stats lives only on the ci-stats branch. A guard that could only ever
    // be green on one branch gets deleted rather than fixed.
    const { problems, pinned } = analyzeMigrations([file('20260101000000_a.sql', UIR_PINNED)])
    expect(problems.filter((p) => p.fn === 'ci_stats')).toEqual([])
    expect(pinned).not.toContain('ci_stats')
    expect(KNOWN_CLIFF_FUNCTIONS).toContain('ci_stats')
  })

  it('is not satisfied by the name merely appearing in prose', () => {
    // `mentionsFunction` keys on function DDL, not on the bare name, so a
    // migration that only talks about ci_stats does not demand a pin for it.
    const { problems } = analyzeMigrations([
      file('20260101000000_a.sql', UIR_PINNED),
      file('20260102000000_b.sql', `-- ci_stats has the same shape as uir_stats.\nselect 1;`),
    ])
    expect(problems).toEqual([])
  })

  it('does not confuse uir_stats with uir_stats_base', () => {
    // `\b` cannot match between `uir_stats` and the `_` that follows it, so
    // uir_stats' pin must not satisfy uir_stats_base — and vice versa. Pin only
    // the base and uir_stats itself must still be reported.
    const base = UIR_PINNED.replace(/uir_stats/g, 'uir_stats_base')
    const { pinned, problems } = analyzeMigrations([
      file('20260101000000_a.sql', base),
      file('20260102000000_b.sql', UIR_UNPINNED),
    ])
    expect(pinned).toEqual(['uir_stats_base'])
    expect(problems.map((p) => p.fn)).toEqual(['uir_stats'])
  })
})

describe('live-body edits — a replace EXECUTEd from inside a DO block', () => {
  // The stats RPCs are ~900 lines and are never restated: a migration splices
  // prosrc in memory and installs it with an EXECUTEd header. That is a real
  // replace, and until 2026-09-30 it was invisible here — the pin could be
  // deleted from 20260930120000 with the guard still green. Both spellings the
  // corpus uses are pinned below, each as a pin-present / pin-deleted pair.
  const liveEdit = (pin: boolean) => `do $rebuild$
declare
  v_src text;
begin
  select prosrc into v_src from pg_proc where proname = 'widget_stats';
  -- execute $head$create or replace function public.widget_stats(p jsonb) -- prose
  raise notice 'about to create or replace function public.widget_stats(p jsonb)';
  execute $head$create or replace function public.widget_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public${pin ? `
  set plan_cache_mode = 'force_custom_plan'` : ''}$head$ || ' as ' || quote_literal(v_src);
end;
$rebuild$;`

  // 20260918150000's spelling: the header split across a concatenation, the SETs
  // in a second literal after the return type.
  const splitEdit = (pin: boolean) => `do $rebuild_base$
declare
  v_new text := 'begin return null; end';
  v_ret text := pg_get_function_result('public.widget_stats(jsonb)'::regprocedure);
begin
  execute 'create or replace function public.widget_stats(p jsonb) returns '
    || v_ret
    || $head$
    language plpgsql stable security invoker
    set search_path = public${pin ? `
    set plan_cache_mode = 'force_custom_plan'` : ''}
    as $head$ || quote_literal(v_new);
end
$rebuild_base$;`

  it('reads the executed header as ONE create carrying its SETs — and nothing from the prose', () => {
    const events = parseMigrationEvents(liveEdit(true))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'create', fn: 'widget_stats', dynamic: true, line: 8 })
    expect(events[0].options.map((o: { name: string }) => o.name)).toEqual(['search_path', 'plan_cache_mode'])
  })

  it('flags a live-body edit that drops the pin, and passes the same edit with it', () => {
    const bad = analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_b.sql', liveEdit(false))])
    expect(bad.problems).toHaveLength(1)
    expect(bad.problems[0]).toMatchObject({ file: '20260102000000_b.sql', fn: 'widget_stats', kind: 'dropped-set' })
    expect(bad.problems[0].reason).toContain('EXECUTEd from inside a DO block')
    const good = analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_b.sql', liveEdit(true))])
    expect(good.problems).toEqual([])
    expect(good.family).toEqual(['widget_stats'])
  })

  it('reads the concatenated spelling too', () => {
    const bad = analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_b.sql', splitEdit(false))])
    expect(bad.problems.map((p) => p.fn)).toEqual(['widget_stats'])
    const good = analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_b.sql', splitEdit(true))])
    expect(good.problems).toEqual([])
  })

  it('replays the executed create in TEXT order against plain DDL in the same file', () => {
    // An ALTER after the DO block restores the pin in the same transaction, so
    // it rescues the drop; the same ALTER placed BEFORE the DO block does not.
    const alter = `alter function public.widget_stats(jsonb) set plan_cache_mode = 'force_custom_plan';`
    const after = analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_b.sql', `${liveEdit(false)}\n${alter}`)])
    expect(after.problems).toEqual([])
    const before = analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_b.sql', `${alter}\n${liveEdit(false)}`)])
    expect(before.problems.map((p) => p.fn)).toEqual(['widget_stats'])
  })
})

describe('live-body edits — a header built with format()', () => {
  // No migration does this yet (2026-09-30); it is the spelling a live-body edit
  // reaches for the day it wants a %L value in the header. The name and the SET
  // option names are still literal text in the format string.
  const formatEdit = (pin: boolean) => `do $rebuild$
declare
  v_src text := 'begin return null; end';
begin
  execute format($head$create or replace function public.widget_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public${pin ? `
  set plan_cache_mode = %L` : ''}
as %L$head$, ${pin ? `'force_custom_plan', ` : ''}v_src);
end;
$rebuild$;`

  it('flags a format() header that drops the pin, and passes it with the pin', () => {
    const bad = analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_b.sql', formatEdit(false))])
    expect(bad.problems.map((p) => p.fn)).toEqual(['widget_stats'])
    const good = analyzeMigrations([file('20260101000000_a.sql', PINNED), file('20260102000000_b.sql', formatEdit(true))])
    expect(good.problems).toEqual([])
    expect(parseMigrationEvents(formatEdit(true))[0].options.map((o: { name: string }) => o.name)).toEqual([
      'search_path',
      'plan_cache_mode',
    ])
  })

  it('reads nothing from a header whose function NAME is a placeholder (a documented edge)', () => {
    // `%I` cannot say which function is being replaced, so the guard has
    // nothing to judge it against; the post-install proconfig check is the
    // live half. Pinned here so a regex change cannot silently start guessing.
    const sql = `do $$
begin
  execute format('create or replace function public.%I(p jsonb) returns jsonb language sql as %L', 'widget_stats', 'select p');
end $$;`
    expect(parseMigrationEvents(sql)).toEqual([])
  })
})

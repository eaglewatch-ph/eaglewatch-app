-- scripts/test_ai_grammar_3d_fixtures.sql
--
-- PR 3d-1 task 11 (extended in 3d-2): proves the render-fixture cleanup list is COMPLETE, from the live catalog. A future FK that points at
-- the fixture tables cannot silently make `ai-grammar-seed.mjs --clean` (or a re-seed) fail or leave rows behind:
--   * walks pg_constraint (foreign keys) transitively from the five parent tables
--     ai_grammar_checks, ai_grammar_runs, ai_grammar_filing_tokens, guard_uirs, sa_critical_incidents, and fails if any
--     referencing table is missing from the script's delete list;
--   * fails if the list names a table that does not exist (a typo would make the cleanup skip it);
--   * 3d-2: the fixtures also own a store (stores) and start sound-offs (guard_soundoffs). Those two parents have many FK
--     children that CASCADE or SET NULL (they cannot block the delete), so for them the proof is narrower and exact: every
--     table with a blocking FK (ON DELETE NO ACTION / RESTRICT) to either must be in the delete list;
--   * #1650: the fixtures also own three guard employees (employees) and the CI detachment (detachments). Those two parents
--     have dozens of FK children that no fixture touches, so listing them all would be wrong; instead every table with a
--     blocking FK to either that is NOT in the delete list must hold zero rows pointing at a fixture id (a trigger that
--     starts writing such a row on seed would otherwise make the employee / detachment delete fail). This data check bites
--     only while the fixtures are SEEDED, so run the proof after a seed (the acceptance run does);
--   * is not vacuous: the walk must reach the known children (checks <- history / rejections / filing decisions, etc.);
--   * audit_log accepts DELETE for service_role and has no DELETE trigger (the cleanup never disables a trigger).
-- Read-only; touches no data.
--
-- HOW TO RUN (PRIVATE stack only; the delete list comes from the script itself, so there is one source of truth):
--   docker exec -i supabase_db_ew-ai3d psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -v delete_tables="$(node scripts/render-fixtures/ai-grammar-seed.mjs --print-delete-tables)" \
--     -f - < scripts/test_ai_grammar_3d_fixtures.sql
-- Expected: four NOTICEs ending "FK inventory: ok", no ERROR.

\set ON_ERROR_STOP on
\if :{?delete_tables}
\else
  \echo 'pass -v delete_tables="$(node scripts/render-fixtures/ai-grammar-seed.mjs --print-delete-tables)"'
  \quit 3
\endif

begin;
select set_config('fixtures.delete_tables', :'delete_tables', true);

do $proof$
declare
  v_listed  text[] := string_to_array(current_setting('fixtures.delete_tables'), ',');
  v_parents regclass[] := array[
    'public.ai_grammar_checks'::regclass, 'public.ai_grammar_runs'::regclass, 'public.ai_grammar_filing_tokens'::regclass,
    'public.guard_uirs'::regclass, 'public.sa_critical_incidents'::regclass];
  v_closure text[];
  v_missing text[];
  v_unknown text[];
  v_blocking text[];
  v_blocking_n int;
  r record;
  v_n bigint;
  v_checked int := 0;
begin
  -- every table that references a parent through an FK, directly or through another referencing table
  with recursive walk(rel, depth) as (
    select c.conrelid, 1
      from pg_constraint c
     where c.contype = 'f' and c.confrelid = any (v_parents)
    union
    select c.conrelid, w.depth + 1
      from pg_constraint c
      join walk w on c.confrelid = w.rel
     where c.contype = 'f' and w.depth < 6
  )
  select coalesce(array_agg(distinct regexp_replace((rel::regclass)::text, '^public\.', '')), '{}') into v_closure from walk;

  -- not vacuous: these children exist today
  if not (v_closure @> array['report_text_history', 'ai_grammar_rejections', 'ai_grammar_filing_decisions', 'uir_share_tokens', 'ai_grammar_checks']) then
    raise exception 'FK inventory walk found only %; the proof would be vacuous', v_closure;
  end if;

  select array_agg(t order by t) into v_missing from unnest(v_closure) t where not (t = any (v_listed));
  if v_missing is not null then
    raise exception 'FK child table(s) % missing from the fixture delete list (%)', v_missing, v_listed;
  end if;

  -- 3d-2 parents: only blocking FKs matter (cascade / set null children cannot stop the delete)
  select coalesce(array_agg(distinct regexp_replace((c.conrelid::regclass)::text, '^public\.', '')), '{}'),
         count(*)
    into v_blocking, v_blocking_n
    from pg_constraint c
   where c.contype = 'f' and c.confdeltype in ('a', 'r')
     and c.confrelid = any (array['public.stores'::regclass, 'public.guard_soundoffs'::regclass]);
  select array_agg(t order by t) into v_missing from unnest(v_blocking) t where not (t = any (v_listed));
  if v_missing is not null then
    raise exception 'table(s) % have a blocking FK to stores / guard_soundoffs and are missing from the fixture delete list (%)', v_missing, v_listed;
  end if;
  -- not vacuous: both parents must be real FK targets at all (cascade / set-null children included)
  if (select count(*) from pg_constraint c where c.contype = 'f' and c.confrelid = 'public.stores'::regclass) = 0
     or (select count(*) from pg_constraint c where c.contype = 'f' and c.confrelid = 'public.guard_soundoffs'::regclass) = 0 then
    raise exception 'stores / guard_soundoffs have no FK children at all; the blocking-FK proof would be vacuous';
  end if;
  raise notice 'FK inventory: stores + guard_soundoffs have % blocking FK child constraint(s), all listed', v_blocking_n;

  -- #1650 parents: employees (fixture guards) and detachments (the CI detachment). Blocking-FK children outside the delete list
  -- must not reference a fixture id (only checkable, and only meaningful, while the fixtures are seeded).
  for r in
    select c.conrelid::regclass::text as child, a.attname as col
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
     where c.contype = 'f' and c.confdeltype in ('a', 'r')
       and c.confrelid = any (array['public.employees'::regclass, 'public.detachments'::regclass])
       and regexp_replace(c.conrelid::regclass::text, '^public\.', '') <> all (v_listed)
  loop
    execute format('select count(*) from %s where %I::text like %L', r.child, r.col, 'e3d00000-0000-4000-8000-%') into v_n;
    if v_n > 0 then
      raise exception '% fixture row(s) in % (column %) point at a fixture employee / detachment but the table is not in the delete list', v_n, r.child, r.col;
    end if;
    v_checked := v_checked + 1;
  end loop;
  if v_checked = 0 then
    raise exception 'employees / detachments have no blocking FK children outside the delete list; the data check would be vacuous';
  end if;
  raise notice 'FK inventory: employees + detachments: % blocking FK column(s) outside the list hold no fixture row', v_checked;

  select array_agg(t order by t) into v_unknown from unnest(v_listed) t where to_regclass('public.' || t) is null;
  if v_unknown is not null then
    raise exception 'delete list names table(s) that do not exist: %', v_unknown;
  end if;

  raise notice 'FK inventory: % referencing tables, all in the delete list of % tables', cardinality(v_closure), cardinality(v_listed);

  if not has_table_privilege('service_role', 'public.audit_log', 'DELETE') then
    raise exception 'service_role cannot DELETE from audit_log - stop and report; do not disable triggers';
  end if;
  if exists (select 1 from pg_trigger t where t.tgrelid = 'public.audit_log'::regclass and not t.tgisinternal and (t.tgtype & 8) <> 0) then
    raise exception 'audit_log has a DELETE trigger - stop and report; do not disable triggers';
  end if;
  raise notice 'FK inventory: ok';
end
$proof$;

rollback;

-- ============================================================================
-- Task 1 measurement harness for the statistics tiered-load design
--   docs/superpowers/specs/2026-09-08-stats-tiered-load-design.md  (§9 Task 1)
--
-- WHAT IT DOES
--   Rebuilds uir_stats / ci_stats from prod's OWN pg_proc.prosrc into throwaway
--   `public._t1_*` copies whose top-level key expressions are wrapped in
--       case when v_keys is null or '<key>' = any(v_keys) then ( ... ) end
--   so the p.keys skip of §4b can be measured without editing the real function.
--   It also emits the same statement standalone (plpgsql locals replaced by
--   literals) so it can be run through EXPLAIN.
--
-- WHY IT IS TRUSTWORTHY
--   Both rebuilds are proved against the live function before any number is
--   taken -- `_t1_u_guard(p) = uir_stats(p)` and the standalone statement's
--   result equals the function's, on the same snapshot. A harness that has not
--   been shown to reproduce the original measures nothing.
--
-- HOW TO RUN   (Supabase MCP execute_sql, project rpsofnajoxtapqclvfyp)
--   1. run this file            -> creates the helpers
--   2. select public._t1_build('uir_stats', '_t1_u_guard', 'guard');
--   3. fidelity arm (MUST be true before trusting any timing):
--        with p as (select '<params>'::jsonb v)
--        select public.uir_stats(v) = public._t1_u_guard(v) from p;
--   4. select * from public._t1_bench2('_t1_u_guard', '<params>'::jsonb,
--        '{"label":["meta","kpis"], "other":null}'::jsonb, 6);
--   5. DROP EVERYTHING when done -- see the teardown at the foot of this file.
--
-- TRAPS THIS FILE ENCODES (each cost a wrong number first)
--   * scanning prosrc with substr(txt,i,1) is O(n^2) on a 40 KB UTF-8 body and
--     times the MCP out -- string_to_array(txt, NULL) once, then index it.
--   * _t1_bench2 runs the reps as the OUTER loop (round-robin over the sets) and
--     discards a warm-up sweep. With the sets as the outer loop the first set
--     pays every cold buffer and a 4-key set measured FASTER than its own
--     1-key subset -- structurally impossible, pure ordering artefact.
--   * take ms_min, not the median: this is a live production database and the
--     upper tail is other people's load, not this statement's cost.
--   * EXPLAIN ANALYZE instrumentation inflates this statement by ~35 %
--     (1,746 ms analyzed vs ~1,290 ms real). Use it for SHAPE, never as the
--     headline latency.
--   * a CTE Scan's actual time INCLUDES materialising the CTE on first touch,
--     and the `CTE <name>` node reports that same work again -- summing "leaf"
--     nodes double-counts every CTE. Attribute with the dependency graph
--     (which key reaches which CTE), not by summing node times.
--   * every MCP execute_sql is its own transaction AND its own session: a
--     failure anywhere rolls back the whole call, and pg_temp objects do not
--     survive to the next call. That is why these live in public and are
--     dropped explicitly.
-- ============================================================================

-- (helper bodies follow; kept verbatim from the measured run)

-- ---------------------------------------------------------------- primitives
-- Split a SQL argument list on top-level commas, honouring '' strings and --
-- comments. Indexes a pre-split char array: substr(txt,i,1) in a loop is
-- O(n^2) on a 40 KB body and blows the MCP timeout.
create or replace function public._t1_split(txt text) returns text[] as $g$
declare
  ca text[] := string_to_array(txt, NULL);
  i int := 1; n int := coalesce(array_length(ca, 1), 0); depth int := 0; starts int := 1;
  out text[] := '{}'; c text;
begin
  while i <= n loop
    c := ca[i];
    if c = '-' and ca[i + 1] = '-' then
      while i <= n and ca[i] <> chr(10) loop i := i + 1; end loop;
      continue;
    end if;
    if c = chr(39) then
      i := i + 1;
      while i <= n loop
        if ca[i] = chr(39) then
          if ca[i + 1] = chr(39) then i := i + 2; continue; end if;
          exit;
        end if;
        i := i + 1;
      end loop;
      i := i + 1; continue;
    end if;
    if c = '(' then depth := depth + 1;
    elsif c = ')' then depth := depth - 1;
    elsif c = ',' and depth = 0 then
      out := out || substr(txt, starts, i - starts); starts := i + 1;
    end if;
    i := i + 1;
  end loop;
  if btrim(substr(txt, starts)) <> '' then out := out || substr(txt, starts); end if;
  return out;
end $g$ language plpgsql immutable;

create or replace function public._t1_matchparen(txt text, open_pos int) returns int as $g$
declare
  ca text[] := string_to_array(txt, NULL);
  i int := open_pos; n int := coalesce(array_length(ca, 1), 0); depth int := 0; c text;
begin
  while i <= n loop
    c := ca[i];
    if c = '-' and ca[i + 1] = '-' then
      while i <= n and ca[i] <> chr(10) loop i := i + 1; end loop;
      continue;
    end if;
    if c = chr(39) then
      i := i + 1;
      while i <= n loop
        if ca[i] = chr(39) then
          if ca[i + 1] = chr(39) then i := i + 2; continue; end if;
          exit;
        end if;
        i := i + 1;
      end loop;
      i := i + 1; continue;
    end if;
    if c = '(' then depth := depth + 1;
    elsif c = ')' then depth := depth - 1; if depth = 0 then return i; end if;
    end if;
    i := i + 1;
  end loop;
  return -1;
end $g$ language plpgsql immutable;

-- ------------------------------------------------- rebuild the guarded copy
-- mode 'guard' wraps every key in a CASE arm keyed off v_keys (the shape §4b
-- proposes). mode 'prune' physically removes the unwanted keys -- the floor a
-- perfect skip could reach, used to show the CASE form costs nothing extra.
create or replace function public._t1_build(p_fn text, p_newname text, p_mode text,
                                            p_keep text[] default null)
returns text as $g$
declare
  src text; anchor text := chr(10) || '  select jsonb_build_object(' || chr(10);
  a int; open_pos int; close_pos int; inner_txt text; parts text[];
  res text := ''; k int; keyname text; newsrc text; nkeys int := 0; allk text[] := '{}';
begin
  select pp.prosrc into src from pg_proc pp
    join pg_namespace nn on nn.oid = pp.pronamespace
   where nn.nspname = 'public' and pp.proname = p_fn and pp.pronargs = 1;
  if src is null then raise exception '_t1_build: % not found', p_fn; end if;
  if (length(src) - length(replace(src, anchor, ''))) / length(anchor) <> 1 then
    raise exception '_t1_build: anchor is not unique in %', p_fn;
  end if;
  a := position(anchor in src);
  open_pos := a + length(anchor) - 2;
  if substr(src, open_pos, 1) <> '(' then raise exception '_t1_build: anchor offset wrong'; end if;
  close_pos := public._t1_matchparen(src, open_pos);
  if close_pos < 0 then raise exception '_t1_build: unbalanced parens'; end if;
  inner_txt := substr(src, open_pos + 1, close_pos - open_pos - 1);
  parts := public._t1_split(inner_txt);
  if array_length(parts, 1) % 2 <> 0 then
    raise exception '_t1_build: odd arg count % in %', array_length(parts, 1), p_fn;
  end if;
  for k in 1 .. array_length(parts, 1) / 2 loop
    keyname := (regexp_match(parts[2*k-1], chr(39) || '([a-z0-9_]+)' || chr(39) || '\s*$'))[1];
    if keyname is null then
      raise exception '_t1_build: arg % is not a bare key literal: %', 2*k-1, right(parts[2*k-1], 120);
    end if;
    allk := allk || keyname;
    if p_mode = 'prune' then
      if p_keep is null or not (keyname = any(p_keep)) then continue; end if;
      res := res || parts[2*k-1] || ',' || parts[2*k] || chr(10) || ',';
    else
      -- the newline before ') end' matters: a key expression may end in a
      -- -- comment, which would otherwise swallow the closing paren
      res := res || parts[2*k-1] || ', case when v_keys is null or '
             || quote_literal(keyname) || ' = any(v_keys) then ('
             || parts[2*k] || chr(10) || ') end' || chr(10) || ',';
    end if;
    nkeys := nkeys + 1;
  end loop;
  if nkeys = 0 then raise exception '_t1_build: nothing kept'; end if;
  res := left(res, length(res) - 1);
  newsrc := substr(src, 1, open_pos) || res || substr(src, close_pos);
  newsrc := replace(newsrc, chr(10) || '  v_result jsonb;',
    chr(10) || '  v_keys text[] := (select array_agg(x) from jsonb_array_elements_text(p->''keys'') x);'
            || chr(10) || '  v_result jsonb;');
  if position('v_keys text[]' in newsrc) = 0 then raise exception '_t1_build: v_result anchor missing'; end if;
  -- force_custom_plan is not optional: without it the 6th call on the
  -- connection switches to a generic plan and every number after it is wrong.
  execute format(
    'create or replace function public.%I(p jsonb) returns jsonb language plpgsql '
    || 'set search_path = public set plan_cache_mode = ''force_custom_plan'' as %L', p_newname, newsrc);
  execute format('revoke all on function public.%I(jsonb) from public, anon, authenticated', p_newname);
  return format('%s -> %s mode=%s kept=%s of %s | %s', p_fn, p_newname, p_mode, nkeys,
                array_length(allk, 1), array_to_string(allk, ' '));
end $g$ language plpgsql;

-- ------------------------------------------------------------------ timing
-- Round-robin bench. reps is the OUTER loop and a full warm-up sweep is
-- discarded, so cold buffers and prod load drift hit every set equally.
create or replace function public._t1_bench2(p_fn text, p jsonb, p_sets jsonb, p_reps int default 6)
returns table(label text, nkeys int, ms_min numeric, ms_p25 numeric, ms_med numeric) as $g$
declare lbls text[]; lbl text; arr jsonb; pp jsonb; r int; i int; t0 timestamptz;
        acc jsonb := '{}'; xs numeric[]; ok jsonb; ms numeric;
begin
  select array_agg(k order by k) into lbls from jsonb_object_keys(p_sets) k;
  for i in 1 .. array_length(lbls,1) loop
    arr := p_sets -> lbls[i];
    if arr is null or arr = 'null'::jsonb then pp := p; else pp := p || jsonb_build_object('keys', arr); end if;
    execute 'select public.' || quote_ident(p_fn) || '($1)' into ok using pp;
  end loop;
  for r in 1 .. p_reps loop
    for i in 1 .. array_length(lbls,1) loop
      lbl := lbls[i];
      arr := p_sets -> lbl;
      if arr is null or arr = 'null'::jsonb then pp := p; else pp := p || jsonb_build_object('keys', arr); end if;
      t0 := clock_timestamp();
      execute 'select public.' || quote_ident(p_fn) || '($1)' into ok using pp;
      ms := round(extract(epoch from clock_timestamp() - t0)::numeric * 1000, 1);
      acc := jsonb_set(acc, array[lbl], coalesce(acc->lbl, '[]'::jsonb) || to_jsonb(ms));
    end loop;
  end loop;
  for i in 1 .. array_length(lbls,1) loop
    lbl := lbls[i];
    select array_agg(v::numeric order by v::numeric) into xs from jsonb_array_elements_text(acc->lbl) v;
    arr := p_sets -> lbl;
    label := lbl;
    nkeys := case when arr is null or arr = 'null'::jsonb then -1 else jsonb_array_length(arr) end;
    ms_min := xs[1];
    ms_p25 := xs[greatest(1, (array_length(xs,1)+3)/4)];
    ms_med := xs[(array_length(xs,1)+1)/2];
    return next;
  end loop;
end $g$ language plpgsql;

-- ------------------------------------- the same statement, standalone, for EXPLAIN
-- p_subs maps each plpgsql local to the SQL literal it holds for this p, so the
-- statement can be planned outside the function. Under force_custom_plan the
-- real call plans with the parameter VALUES known, so literals are faithful.
create or replace function public._t1_stmt(p_fn text, p_keep text[], p_subs jsonb) returns text as $g$
declare
  src text;
  a1 text := chr(10) || '  with inp as materialized (';
  a2 text := chr(10) || '  select jsonb_build_object(' || chr(10);
  stmt_start int; open_pos int; close_pos int; inner_txt text; parts text[];
  res text := ''; k int; keyname text; stmt text; nkeys int := 0; kv record;
begin
  select pp.prosrc into src from pg_proc pp join pg_namespace nn on nn.oid = pp.pronamespace
   where nn.nspname='public' and pp.proname = p_fn and pp.pronargs = 1;
  if src is null then raise exception '_t1_stmt: % not found', p_fn; end if;
  if (length(src) - length(replace(src, a1, ''))) / length(a1) <> 1 then
    raise exception '_t1_stmt: CTE anchor not unique in %', p_fn; end if;
  if (length(src) - length(replace(src, a2, ''))) / length(a2) <> 1 then
    raise exception '_t1_stmt: select anchor not unique in %', p_fn; end if;
  stmt_start := position(a1 in src) + 1;
  open_pos   := position(a2 in src) + length(a2) - 2;
  if substr(src, open_pos, 1) <> '(' then raise exception '_t1_stmt: anchor offset wrong'; end if;
  close_pos  := public._t1_matchparen(src, open_pos);
  inner_txt  := substr(src, open_pos + 1, close_pos - open_pos - 1);
  parts      := public._t1_split(inner_txt);
  for k in 1 .. array_length(parts, 1) / 2 loop
    keyname := (regexp_match(parts[2*k-1], chr(39) || '([a-z0-9_]+)' || chr(39) || '\s*$'))[1];
    if keyname is null then raise exception '_t1_stmt: bad key at %', 2*k-1; end if;
    if p_keep is not null and not (keyname = any(p_keep)) then continue; end if;
    res := res || parts[2*k-1] || ',' || parts[2*k] || chr(10) || ',';
    nkeys := nkeys + 1;
  end loop;
  if nkeys = 0 then raise exception '_t1_stmt: nothing kept'; end if;
  stmt := substr(src, stmt_start, open_pos - stmt_start + 1) || left(res, length(res)-1) || chr(10) || '  )';
  -- v_* first, then the bare `p`, so an inserted literal is never re-scanned
  for kv in select key, value from jsonb_each_text(p_subs) where key like 'v!_%' escape '!' loop
    stmt := regexp_replace(stmt, '\m' || kv.key || '\M', kv.value, 'g');
  end loop;
  if p_subs ? 'p' then stmt := regexp_replace(stmt, '\mp\M', p_subs->>'p', 'g'); end if;
  -- v_uir_shortfall_daily / v_uir_guard_attendance are VIEW names, not locals; anything else left over
  -- is a substitution I forgot, and would silently plan a different statement
  if stmt ~ '\mv_[a-z_]+\M' and (regexp_match(stmt, '\m(v_[a-z_]+)\M'))[1] not in ('v_uir_shortfall_daily','v_uir_guard_attendance') then
    raise exception '_t1_stmt: unsubstituted local: %', (regexp_match(stmt, '\m(v_[a-z_]+)\M'))[1];
  end if;
  return stmt;
end $g$ language plpgsql;

create or replace function public._t1_run(p_fn text, p_keep text[], p_subs jsonb) returns jsonb as $g$
declare j jsonb; begin execute public._t1_stmt(p_fn, p_keep, p_subs) into j; return j; end $g$ language plpgsql;

create or replace function public._t1_explain(p_fn text, p_keep text[], p_subs jsonb, p_analyze bool default true)
returns table(keep text, nkeys int, plan_ms numeric, exec_ms numeric) as $g$
declare j json; stmt text; begin
  stmt := public._t1_stmt(p_fn, p_keep, p_subs);
  -- SUMMARY ON is what reports Planning Time without executing (§4c)
  if p_analyze then execute 'explain (analyze, buffers, summary on, format json) ' || stmt into j;
  else               execute 'explain (summary on, format json) ' || stmt into j; end if;
  keep := coalesce(array_to_string(p_keep, ','), 'ALL');
  nkeys := coalesce(array_length(p_keep, 1), -1);
  plan_ms := round((j->0->>'Planning Time')::numeric, 1);
  exec_ms := round((j->0->>'Execution Time')::numeric, 1);
  return next;
end $g$ language plpgsql;

-- Same, but keeping ALL the CASE arms and folding a literal want-array, so the
-- planning cost of the GUARDED statement (the production shape) is measured
-- rather than the planning cost of a pruned one.
create or replace function public._t1_stmt_g(p_fn text, p_want text[], p_subs jsonb) returns text as $g$
declare
  src text;
  a1 text := chr(10) || '  with inp as materialized (';
  a2 text := chr(10) || '  select jsonb_build_object(' || chr(10);
  stmt_start int; open_pos int; close_pos int; inner_txt text; parts text[];
  res text := ''; k int; keyname text; stmt text; kv record; warr text;
begin
  select pp.prosrc into src from pg_proc pp join pg_namespace nn on nn.oid = pp.pronamespace
   where nn.nspname='public' and pp.proname = p_fn and pp.pronargs = 1;
  stmt_start := position(a1 in src) + 1;
  open_pos   := position(a2 in src) + length(a2) - 2;
  close_pos  := public._t1_matchparen(src, open_pos);
  inner_txt  := substr(src, open_pos + 1, close_pos - open_pos - 1);
  parts      := public._t1_split(inner_txt);
  warr := case when p_want is null then 'null::text[]' else quote_literal(p_want::text) || '::text[]' end;
  for k in 1 .. array_length(parts, 1) / 2 loop
    keyname := (regexp_match(parts[2*k-1], chr(39) || '([a-z0-9_]+)' || chr(39) || '\s*$'))[1];
    res := res || parts[2*k-1] || ', case when ' || warr || ' is null or '
           || quote_literal(keyname) || ' = any(' || warr || ') then ('
           || parts[2*k] || chr(10) || ') end' || chr(10) || ',';
  end loop;
  stmt := substr(src, stmt_start, open_pos - stmt_start + 1) || left(res, length(res)-1) || chr(10) || '  )';
  for kv in select key, value from jsonb_each_text(p_subs) where key like 'v!_%' escape '!' loop
    stmt := regexp_replace(stmt, '\m' || kv.key || '\M', kv.value, 'g');
  end loop;
  if p_subs ? 'p' then stmt := regexp_replace(stmt, '\mp\M', p_subs->>'p', 'g'); end if;
  return stmt;
end $g$ language plpgsql;

create or replace function public._t1_explain_g(p_fn text, p_want text[], p_subs jsonb, p_analyze bool default true)
returns table(keep text, plan_ms numeric, exec_ms numeric) as $g$
declare j json; stmt text; begin
  stmt := public._t1_stmt_g(p_fn, p_want, p_subs);
  if p_analyze then execute 'explain (analyze, buffers, summary on, format json) ' || stmt into j;
  else               execute 'explain (summary on, format json) ' || stmt into j; end if;
  keep := 'GUARDED[' || coalesce(array_to_string(p_want, ','), 'ALL') || ']';
  plan_ms := round((j->0->>'Planning Time')::numeric, 1);
  exec_ms := round((j->0->>'Execution Time')::numeric, 1);
  return next;
end $g$ language plpgsql;

-- Flatten the plan tree. NOTE self_ms is only meaningful WITHIN a subtree: a
-- CTE Scan's time includes materialising the CTE, which the `CTE <name>` node
-- reports again, so summing "leaves" double-counts every CTE. Use this to see
-- SHAPE; attribute cost with the key -> CTE dependency graph instead.
create or replace function public._t1_nodes(p_fn text, p_want text[], p_subs jsonb)
returns table(d int, node text, subplan text, rel text, loops numeric, self_ms numeric, tot_ms numeric, rws numeric, is_leaf bool)
as $g$
declare j json; stmt text;
begin
  stmt := public._t1_stmt_g(p_fn, p_want, p_subs);
  execute 'explain (analyze, buffers, summary on, format json) ' || stmt into j;
  return query
  with recursive w(dd, n) as (
    select 0, (j->0->'Plan')::jsonb
    union all
    select w.dd + 1, c from w, lateral jsonb_array_elements(w.n->'Plans') c where w.n ? 'Plans'
  )
  select w.dd, w.n->>'Node Type', w.n->>'Subplan Name',
         coalesce(w.n->>'Relation Name', w.n->>'CTE Name', w.n->>'Function Name'),
         (w.n->>'Actual Loops')::numeric,
         round(((w.n->>'Actual Total Time')::numeric * (w.n->>'Actual Loops')::numeric)
               - coalesce((select sum((c->>'Actual Total Time')::numeric * (c->>'Actual Loops')::numeric)
                           from jsonb_array_elements(w.n->'Plans') c), 0), 1),
         round((w.n->>'Actual Total Time')::numeric * (w.n->>'Actual Loops')::numeric, 1),
         (w.n->>'Actual Rows')::numeric,
         not (w.n ? 'Plans')
  from w;
end $g$ language plpgsql;

-- ------------------------------------------- local -> literal maps, per function
-- These mirror each function's own DECLARE block. If a function gains a local,
-- add it here or _t1_stmt raises rather than planning a different statement.
create or replace function public._t1_subs_uir(p jsonb) returns jsonb as $g$
  select jsonb_build_object(
    'v_from_d', quote_literal(p->>'from') || '::date',
    'v_to_d',   quote_literal(p->>'to')   || '::date',
    'v_from',   quote_literal((p->>'from') || 'T00:00:00+08:00')     || '::timestamptz',
    'v_to',     quote_literal((p->>'to')   || 'T23:59:59.999+08:00') || '::timestamptz',
    'v_by',     quote_literal(coalesce(nullif(p->>'by',''),'month'))       || '::text',
    'v_basis',  quote_literal(coalesce(nullif(p->>'basis',''),'incident')) || '::text',
    'v_store_ids','null::uuid[]', 'v_det_ids','null::uuid[]', 'v_scoped','false',
    'v_client','null::uuid','v_area','null::text','v_city','null::text',
    'v_region','null::text','v_pc','null::text','v_det','null::uuid',
    'v_store','null::uuid','v_sa','null::uuid','v_guard','null::uuid','v_dow','null::int',
    'v_mcdo',(select quote_literal(id::text)||'::uuid' from public.clients where name='McDonalds' limit 1),
    'v_reviewers', case when coalesce((p->>'include_reviewers')::bool,false) then 'true' else 'false' end,
    'p', quote_literal(p::text) || '::jsonb')
$g$ language sql stable;

create or replace function public._t1_subs_ci(p jsonb) returns jsonb as $g$
  select jsonb_build_object(
    'v_from_d', quote_literal(p->>'from') || '::date',
    'v_to_d',   quote_literal(p->>'to')   || '::date',
    'v_from',   quote_literal((p->>'from') || 'T00:00:00+08:00')     || '::timestamptz',
    'v_to',     quote_literal((p->>'to')   || 'T23:59:59.999+08:00') || '::timestamptz',
    'v_by',     quote_literal(coalesce(nullif(p->>'by',''),'month'))       || '::text',
    'v_basis',  quote_literal(coalesce(nullif(p->>'basis',''),'incident')) || '::text',
    'v_client','null::uuid','v_area','null::text','v_city','null::text',
    'v_region','null::text','v_pc','null::text','v_det','null::uuid','v_sa','null::uuid',
    'v_resolve_days', coalesce(nullif(p->'targets'->>'resolve_days',''),'14') || '::numeric',
    'v_email_days',   coalesce(nullif(p->'targets'->>'email_days',''),'2')    || '::numeric',
    'v_lag_from',     quote_literal(coalesce(nullif(p->'targets'->>'delivery_lag_from',''),'2026-08-21')) || '::date',
    'p', quote_literal(p::text) || '::jsonb')
$g$ language sql stable;

-- A new function is born with EXECUTE granted to PUBLIC; these are measurement
-- scaffolding and must never be reachable over PostgREST.
revoke all on function
  public._t1_split(text), public._t1_matchparen(text,int),
  public._t1_build(text,text,text,text[]), public._t1_bench2(text,jsonb,jsonb,int),
  public._t1_stmt(text,text[],jsonb), public._t1_stmt_g(text,text[],jsonb),
  public._t1_run(text,text[],jsonb), public._t1_explain(text,text[],jsonb,bool),
  public._t1_explain_g(text,text[],jsonb,bool), public._t1_nodes(text,text[],jsonb),
  public._t1_subs_uir(jsonb), public._t1_subs_ci(jsonb)
  from public, anon, authenticated;

-- ============================================================================
-- TEARDOWN -- run this when the measurement is done. Nothing here belongs on
-- prod between sessions.
--
--   do $t$ declare r record; begin
--     for r in select p.oid::regprocedure sig from pg_proc p
--              join pg_namespace n on n.oid = p.pronamespace
--              where n.nspname = 'public' and p.proname like '\_t1\_%'
--     loop execute 'drop function ' || r.sig; end loop;
--   end $t$;
--   select count(*) as should_be_zero from pg_proc p
--     join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname='public' and p.proname like '\_t1\_%';
-- ============================================================================

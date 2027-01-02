-- No function that runs with the CALLER's rights, and that a login can run, names a column logins cannot read (#788).
-- Such a function answers 42501 when it is called. Migration account_and_store_contact_columns proves through pg_depend
-- that no rule and no login-readable view names a closed column; function bodies are not dependency-tracked, so this reads
-- their TEXT. Run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- Closed columns   from the catalog: public relations where `authenticated` reads some columns and not others.
-- Functions read   schema public, caller's rights, sql / plpgsql, and `authenticated` may EXECUTE it OR it hangs on a
--                  trigger (firing a trigger needs no EXECUTE).
-- Findings         inside one statement that names the table: alias.column, the bare column name, and the whole row as
--                  alias.*, (alias), name(alias, …), select alias into/from, returning alias, select *, returning *.
-- It reads text, so a finding may be a name that is not that column: those are the judged EXCEPTIONS below.
--
-- NOT SEEN: names built at run time in dynamic SQL; a statement cut in two by a `;` inside a literal; languages other
-- than sql and plpgsql; a whole row written another way (`alias::text`, `alias is null`, a later argument of a call such
-- as jsonb_build_object('key', alias), a later column of a select list); `excluded.column` in an upsert.
--
-- The last part proves the detector on made-up functions, through the same pg_temp.findings(); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

create function pg_temp.closed_columns() returns table (rel text, col text) language sql stable as $$
  select c.relname::text, a.attname::text
    from pg_class c
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
   where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
     and has_any_column_privilege('authenticated', c.oid, 'SELECT')
     and not has_column_privilege('authenticated', c.oid, a.attnum, 'SELECT')
$$;

-- A function body as the text to search.
create function pg_temp.read_text(src text) returns text language sql immutable as $$
  with
    -- comments out; a string literal is matched whole and kept, so a -- or /* inside one is not a comment
    uncommented as (select regexp_replace(src, '(''([^'']|'''')*'')|--[^\n]*|/\*([^*]|\*+[^*/])*\*+/', '\1 ', 'g') as t),
    -- lower case, every run of white space to one space
    one_line as (select regexp_replace(lower(t), '[[:space:]]+', ' ', 'g') as t from uncommented),
    -- one-word literals out: a json key such as 'city' is not the column city
    no_keys as (select regexp_replace(t, '''[a-z0-9_]*''', ''' ''', 'g') as t from one_line)
  -- the column list of an insert out: a write is not a read
  select regexp_replace(t,
           '(?<=insert into [a-z0-9_.]+( as [a-z0-9_]+)?) ?\( ?[a-z_][a-z0-9_]*( ?, ?[a-z_][a-z0-9_]*)* ?\)', ' ', 'g')
    from no_keys
$$;

create function pg_temp.findings() returns table (fn text, rel text, col text, how text) language sql stable as $$
  with
    closed as (select * from pg_temp.closed_columns()),
    funcs as (
      select format('%s(%s)', p.proname, oidvectortypes(p.proargtypes)) as fn,
             pg_temp.read_text(coalesce(pg_get_function_sqlbody(p.oid), p.prosrc)) as body
        from pg_proc p
        join pg_language l on l.oid = p.prolang
       where p.pronamespace = 'public'::regnamespace and not p.prosecdef and l.lanname in ('sql', 'plpgsql')
         and (has_function_privilege('authenticated', p.oid, 'EXECUTE')
              or exists (select 1 from pg_trigger t where t.tgfoid = p.oid and not t.tgisinternal))),
    -- one row per statement; in an update, the `set column =` targets go too (writes)
    statements as (
      select f.fn,
             case when s.stmt ~ '\mupdate\M' then regexp_replace(s.stmt, '(?<= set |, )[a-z_][a-z0-9_]* ?=', '=', 'g')
                  else s.stmt end as stmt
        from funcs f, lateral regexp_split_to_table(f.body, ';') as s(stmt)),
    -- a column counts only in a statement that names its table
    named as (
      select s.fn, s.stmt, r.rel
        from statements s
        join (select distinct c.rel from closed c) r on s.stmt ~ ('\m' || r.rel || '\M')),
    -- the names the table goes by there: its own, and the word after it unless that word is SQL
    aliases as (
      select n.fn, n.stmt, n.rel, n.rel as alias from named n
      union
      select n.fn, n.stmt, n.rel, m[2]
        from named n, lateral regexp_matches(n.stmt, '\m' || n.rel || ' (as )?([a-z_][a-z0-9_]*)', 'g') as m
       where m[2] not in ('and', 'as', 'cross', 'default', 'do', 'except', 'fetch', 'for', 'from', 'full', 'group', 'having',
                          'in', 'inner', 'intersect', 'into', 'is', 'join', 'left', 'limit', 'loop', 'natural', 'offset', 'on',
                          'or', 'order', 'returning', 'right', 'select', 'set', 'then', 'union', 'using', 'values', 'where',
                          'window')),
    hits as (
      -- alias.column
      select a.fn, a.rel, c.col, 'alias.column' as how
        from aliases a join closed c on c.rel = a.rel
       where a.stmt ~ ('(?<![a-z0-9_.])(public\.)?' || a.alias || '\.' || c.col || '\M')
      union all
      -- the bare column name: not after a dot or ` as `, not a function's name
      select n.fn, n.rel, c.col, 'bare name'
        from named n join closed c on c.rel = n.rel
       where n.stmt ~ ('(?<![a-z0-9_.])(?<! as )' || c.col || '(?![a-z0-9_(])')
      union all
      -- the whole row, through the alias
      select a.fn, a.rel, '*', 'whole row'
        from aliases a
       where a.stmt ~ ('(?<![a-z0-9_.])(public\.)?' || a.alias || '\.\*')            -- alias.*
          or a.stmt ~ ('\( ?' || a.alias || ' ?\)')                                   -- name(alias), (alias).column
          or a.stmt ~ ('[a-z0-9_] ?\( ?(distinct )?' || a.alias || '( ?,| order by )') -- name(alias, …
          or a.stmt ~ ('\mselect (distinct )?' || a.alias || ' (into|from)\M')
          or a.stmt ~ ('\mreturning ' || a.alias || '( into\M| ?[),]| ?$)')
      union all
      -- select * from the table, and returning * of a write to it
      select n.fn, n.rel, '*', 'star'
        from named n
       where n.stmt ~ ('(?<=(select|distinct|all|,) ?)\* (into [a-z0-9_., ]+ )?from ([a-z0-9_., =]+ )?(public\.)?'
                       || n.rel || '\M')
          or n.stmt ~ ('(update|insert into|delete from) (only )?(public\.)?' || n.rel || '\M.* returning \*'))
  select h.fn, h.rel, h.col, string_agg(distinct h.how, ', ' order by h.how) from hits h group by h.fn, h.rel, h.col
$$;

select isnt_empty('select * from pg_temp.closed_columns()',
  'the catalog reports columns that logins cannot read (an empty list would pass every check below)');

-- ===== the real check, before any made-up function exists =====
-- Exceptions: a finding whose name is NOT that column. Each is judged from the function's text; a real read is a bug to fix.
create temp table exceptions (fn text, rel text, col text, reason text);
insert into exceptions values
  ('ci_stats(jsonb)',                'employees', 'city',       'city of its own incident rows; employees gives id and full_name only'),
  ('ci_stats(jsonb)',                'profiles',  'created_at', 'created_at of its own incident rows; profiles gives id and full_name only'),
  ('ci_stats_now(jsonb)',            'profiles',  'created_at', 'created_at of its own incident rows; profiles gives id and full_name only'),
  ('uir_stats(jsonb)',               'employees', 'city',       'city of its own report rows; employees gives id, guard_code and full_name only'),
  ('uir_stats(jsonb)',               'profiles',  'created_at', 'created_at of its own report rows; profiles gives id and full_name only'),
  ('doc201_clinic_flow(date, date)', 'employees', '*',          'the whole-row `e` there is employee_document_events; employees gives id and status only');
create temp table found_now as select * from pg_temp.findings();

select is(
  (select string_agg(format('%s names %s.%s (%s)', f.fn, f.rel, f.col, f.how), '; ' order by f.fn, f.rel, f.col)
     from found_now f
    where not exists (select 1 from exceptions e where (e.fn, e.rel, e.col) = (f.fn, f.rel, f.col))),
  null::text,
  'no function a login runs with its own rights reads a closed column. One listed here answers 42501: read the column through '
  'a SECURITY DEFINER function or the server''s own client; add an exception only when the name is not that column');
select is(
  (select string_agg(format('%s names %s.%s', e.fn, e.rel, e.col), '; ' order by e.fn, e.rel, e.col)
     from exceptions e
    where not exists (select 1 from found_now f where (f.fn, f.rel, f.col) = (e.fn, e.rel, e.col))),
  null::text,
  'every listed exception still matches a finding (remove the ones listed here)');

-- ===== the detector proves itself on made-up functions =====
-- one bad function per form; each names what it must be found with
create function public.pgtap788_alias_column() returns text language sql
  as 'select p.email from public.profiles p where p.id = auth.uid()';
create function public.pgtap788_bare_column() returns text language sql
  as 'select contact_number from public.profiles where id = auth.uid()';
create function public.pgtap788_after_literal() returns text language sql
  as 'select ''-- not a comment '' || p.email from public.profiles p where p.id = auth.uid()';
create function public.pgtap788_alias_star() returns jsonb language sql
  as 'select to_jsonb(x) from (select s.* from public.mcdo_stores s) x limit 1';
create function public.pgtap788_call_alone() returns jsonb language sql
  as 'select to_jsonb(p) from public.profiles p where p.id = auth.uid()';
create function public.pgtap788_call_first() returns text language sql
  as 'select concat(p, 1) from public.profiles p where p.id = auth.uid()';
create function public.pgtap788_call_ordered() returns jsonb language sql
  as 'select jsonb_agg(s order by s.id) from public.mcdo_stores s';
create function public.pgtap788_select_row() returns text language plpgsql as $$
declare r record;
begin
  select p into r from public.profiles p where p.id = auth.uid();
  return r::text;
end $$;
create function public.pgtap788_returning_row() returns text language plpgsql as $$
declare r record;
begin
  update public.profiles as p set full_name = p.full_name where p.id = auth.uid() returning p into r;
  return r::text;
end $$;
create function public.pgtap788_select_star() returns setof public.profiles language sql
  as 'select * from public.profiles where id = auth.uid()';
create function public.pgtap788_returning_star() returns text language plpgsql as $$
declare r record;
begin
  update public.mcdo_stores set store_name = store_name where id is null returning * into r;
  return r::text;
end $$;
-- not granted to anyone: it is reached through its trigger
create function public.pgtap788_trigger() returns trigger language plpgsql as $$
begin
  perform email from public.profiles where id = auth.uid();
  return new;
end $$;
create temp table pgtap788_t (x int);
create trigger pgtap788 before insert on pgtap788_t for each row execute function public.pgtap788_trigger();

-- good ones: none of these may be found
create function public.pgtap788_definer() returns text language sql security definer set search_path = public
  as 'select p.email from public.profiles p where p.id = auth.uid()';
create function public.pgtap788_not_granted() returns text language sql
  as 'select p.email from public.profiles p where p.id = auth.uid()';
create function public.pgtap788_other_table() returns timestamptz language sql
  as 'select e.created_at from public.employees e join public.profiles p on p.id = e.user_id where p.id = auth.uid()';
create function public.pgtap788_comment() returns text language sql as $$
  select p.full_name /* p.email, to_jsonb(p) */ from public.profiles p -- contact_number
   where p.id = auth.uid()
$$;
create function public.pgtap788_writes_update() returns void language sql
  as 'update public.profiles set full_name = ''pgTAP'', email = ''w@pgtap.invalid'' where id = auth.uid()';
create function public.pgtap788_writes_insert() returns void language sql
  as 'insert into public.profiles (id, email) values (auth.uid(), ''w@pgtap.invalid'')';

-- new functions in public are born closed (functions_born_closed), so each grant is explicit
grant execute on function
  public.pgtap788_alias_column(), public.pgtap788_bare_column(), public.pgtap788_after_literal(), public.pgtap788_alias_star(),
  public.pgtap788_call_alone(), public.pgtap788_call_first(), public.pgtap788_call_ordered(), public.pgtap788_select_row(),
  public.pgtap788_returning_row(), public.pgtap788_select_star(), public.pgtap788_returning_star(), public.pgtap788_definer(),
  public.pgtap788_other_table(), public.pgtap788_comment(), public.pgtap788_writes_update(), public.pgtap788_writes_insert()
  to authenticated;
grant insert on pgtap788_t to authenticated;

-- call = what a login's call must do: '42501', or 'ok'; null = not called here
create temp table cases (fn text, expected text, call text, label text);
insert into cases values
  ('pgtap788_alias_column()',    'profiles.email',          '42501', 'alias.column'),
  ('pgtap788_bare_column()',     'profiles.contact_number', '42501', 'the bare column name'),
  ('pgtap788_after_literal()',   'profiles.email',          '42501', 'a read after a literal that looks like a comment'),
  ('pgtap788_alias_star()',      'mcdo_stores.*',           '42501', 'alias.*'),
  ('pgtap788_call_alone()',      'profiles.*',              '42501', 'name(alias)'),
  ('pgtap788_call_first()',      'profiles.*',              '42501', 'name(alias, …)'),
  ('pgtap788_call_ordered()',    'mcdo_stores.*',           '42501', 'name(alias order by …)'),
  ('pgtap788_select_row()',      'profiles.*',              '42501', 'select alias into'),
  ('pgtap788_returning_row()',   'profiles.*',              '42501', 'returning alias'),
  ('pgtap788_select_star()',     'profiles.*',              '42501', 'select *'),
  ('pgtap788_returning_star()',  'mcdo_stores.*',           '42501', 'returning *'),
  ('pgtap788_trigger()',         'profiles.email',          null,    'a trigger function nobody may EXECUTE'),
  ('pgtap788_definer()',         null,                      'ok',    'SECURITY DEFINER'),
  ('pgtap788_not_granted()',     null,                      null,    'no login may run it and no trigger fires it'),
  ('pgtap788_other_table()',     null,                      'ok',    'the same column name, of another table'),
  ('pgtap788_comment()',         null,                      'ok',    'the name only in a comment'),
  ('pgtap788_writes_update()',   null,                      'ok',    'an update that only writes the column'),
  ('pgtap788_writes_insert()',   null,                      null,    'an insert that only writes the column');
grant select on cases to authenticated;

create temp table proof as select * from pg_temp.findings();
select is((select string_agg(p.rel || '.' || p.col, ' ' order by p.rel, p.col) from proof p where p.fn = c.fn), c.expected,
          case when c.expected is null then 'not found: ' else 'found: ' end || c.label)
  from cases c;
select ok(not has_function_privilege('authenticated', 'public.pgtap788_trigger()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.pgtap788_not_granted()', 'EXECUTE'),
          'the two functions left ungranted really are closed to logins');

-- what the detector says is what a login gets
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"57ac0000-0000-4000-8000-000000000788","role":"authenticated"}', true);
select throws_ok('select public.' || c.fn, '42501', null, 'a login is refused: ' || c.label) from cases c where c.call = '42501';
select lives_ok('select public.' || c.fn, 'a login is answered: ' || c.label) from cases c where c.call = 'ok';
select throws_ok('insert into pgtap788_t values (1)', '42501', null, 'a login is refused: the trigger function');
reset role;

select * from finish();
rollback;

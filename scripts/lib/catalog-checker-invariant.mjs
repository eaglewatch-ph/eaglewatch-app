// Pure half of scripts/check-catalog-checker-role.mjs: what the login `catalog_checker` may hold (migration
// 20270415100200_catalog_checker_role.sql), as one catalog query, plus the census floor. Every row that is not the census
// row is a finding. The SQL reads system catalogs only, which any role may read: the weekly run connects AS
// catalog_checker itself. The controls that prove each rule can fail: scripts/sql-arms/20270415100200-catalog-checker-role.mjs.

export const CHECKER_ROLE = 'catalog_checker'
/** The only functions the role may run (all in public, no arguments). A new one is granted by a migration and added HERE. */
export const ALLOWED_FUNCTIONS = ['security_definer_grant_audit', 'storage_reference_arms', 'encoded_photo_object_names']
const SETTINGS = ['default_transaction_read_only=on', 'statement_timeout=60s']

const textArray = (items) => `ARRAY[${items.map((i) => `'${i}'`).join(', ')}]::text[]`

// LOGIN is not judged: off in a replay, on in production. CONNECT and TEMP through PUBLIC are stock and not judged.
export function buildCatalogCheckerSql() {
  return `with r as (
  select oid, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolconnlimit
  from pg_catalog.pg_roles where rolname = '${CHECKER_ROLE}'
),
db as (select oid, datname from pg_catalog.pg_database where datname = current_database()),
-- Every schema but the per-session temp and TOAST ones. reachable = a non-system schema the role has USAGE on.
ns as (
  select n.oid, n.nspname,
         n.nspname in ('pg_catalog', 'information_schema') as is_system,
         n.nspname not in ('pg_catalog', 'information_schema')
           and coalesce((select pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE') from r), false) as reachable
  from pg_catalog.pg_namespace n
  where n.nspname !~ '^pg_(toast|temp)'
),
rel as (
  select c.oid, c.relname, c.relacl, n.nspname, n.is_system, n.reachable
  from pg_catalog.pg_class c join ns n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
),
fn as (
  select p.oid, p.proname, p.proacl, n.nspname, n.reachable,
         n.nspname = 'public' and p.prokind = 'f' and p.pronargs = 0 and p.proname = any (${textArray(ALLOWED_FUNCTIONS)}) as allowed,
         exists (select 1 from pg_catalog.pg_depend d
                  where d.classid = 'pg_catalog.pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e') as from_extension
  from pg_catalog.pg_proc p join ns n on n.oid = p.pronamespace
)
select kind, object from (
  select 'role-missing' as kind, '${CHECKER_ROLE}' as object where not exists (select 1 from r)
  union all
  select 'attribute', a.name
  from r cross join lateral (values
    ('superuser', r.rolsuper), ('inherit', r.rolinherit), ('createdb', r.rolcreatedb), ('createrole', r.rolcreaterole),
    ('replication', r.rolreplication), ('bypassrls', r.rolbypassrls), ('connection limit is not 10', r.rolconnlimit <> 10)
  ) a(name, differs)
  where a.differs
  union all
  -- The effective value: this database's override when there is one, else the role-wide one.
  select 'setting-missing', want
  from r cross join unnest(${textArray(SETTINGS)}) want
  where not coalesce((
    select want = any (s.setconfig) from pg_catalog.pg_db_role_setting s
     where s.setrole = r.oid and s.setdatabase in (0, (select oid from db))
       and exists (select 1 from unnest(s.setconfig) c where split_part(c, '=', 1) = split_part(want, '=', 1))
     order by s.setdatabase desc limit 1), false)
  union all
  select 'member-of', g.rolname::text
  from r join pg_catalog.pg_auth_members m on m.member = r.oid join pg_catalog.pg_roles g on g.oid = m.roleid
  union all
  -- pg_shdepend covers every kind of object, in this database and the others: 'o' = the role owns it, 'a' = its ACL names
  -- the role. For 'a', what the other branches read (rel, fn, ns and this database) is left to them.
  select case d.deptype when 'o' then 'owns' else 'other-grant' end,
         case when d.dbid = 0 or d.dbid = (select oid from db)
              then pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid)
              else 'an object in database ' || coalesce((select x.datname::text from pg_catalog.pg_database x where x.oid = d.dbid), d.dbid::text)
         end
  from r join pg_catalog.pg_shdepend d
    on d.refclassid = 'pg_catalog.pg_authid'::regclass and d.refobjid = r.oid
  where d.deptype = 'o'
     or (d.deptype = 'a'
       and not (d.dbid = (select oid from db)
         and ((d.classid = 'pg_catalog.pg_class'::regclass and d.objid in (select oid from rel))
           or (d.classid = 'pg_catalog.pg_proc'::regclass and d.objid in (select oid from fn))
           or (d.classid = 'pg_catalog.pg_namespace'::regclass and d.objid in (select oid from ns))))
       and not (d.classid = 'pg_catalog.pg_database'::regclass and d.objid = (select oid from db)))
  union all
  select 'schema-usage', n.nspname::text from ns n where n.reachable and n.nspname <> 'public'
  union all
  select 'schema-create', n.nspname::text from r, ns n where pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')
  union all
  select 'database-create', db.datname::text from r, db where pg_catalog.has_database_privilege(r.oid, db.oid, 'CREATE')
  union all
  -- An entry on this database that names the role, with or without grant option (CREATE is the row above).
  select case when bool_or(a.is_grantable) then 'grant-option' else 'other-grant' end, 'database ' || a.privilege_type
  from r, pg_catalog.pg_database x cross join lateral pg_catalog.aclexplode(x.datacl) a
  where x.oid = (select oid from db) and a.grantee = r.oid and a.privilege_type <> 'CREATE'
  group by a.privilege_type
  union all
  -- By name counts anywhere; PUBLIC's only in a schema the role can reach (a stock stack has such grants elsewhere).
  select 'relation-grant', format('%I.%I', c.nspname, c.relname)
  from r, rel c
  where exists (
    select 1 from (
      select a.grantee from pg_catalog.aclexplode(c.relacl) a
      union all
      select a.grantee from pg_catalog.pg_attribute att cross join lateral pg_catalog.aclexplode(att.attacl) a
       where att.attrelid = c.oid and not att.attisdropped
    ) g
    where g.grantee = r.oid or (g.grantee = 0 and c.reachable)
  )
  union all
  select 'function-extra', format('%I.%I(%s)', f.nspname, f.proname, pg_catalog.pg_get_function_identity_arguments(f.oid))
  from r, fn f
  where not f.allowed
    and (exists (select 1 from pg_catalog.aclexplode(f.proacl) a where a.grantee = r.oid)
      or (f.reachable and not f.from_extension and pg_catalog.has_function_privilege(r.oid, f.oid, 'EXECUTE')))
  union all
  -- What it may hold, it may not pass on.
  select 'grant-option', 'schema ' || n.nspname
  from r, ns n
  where (n.nspname = 'public' or n.is_system) and pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE WITH GRANT OPTION')
  union all
  select 'grant-option', format('public.%I()', f.proname)
  from r, fn f where f.allowed and pg_catalog.has_function_privilege(r.oid, f.oid, 'EXECUTE WITH GRANT OPTION')
  union all
  -- Without USAGE on public the role cannot run them either, whatever the function's own ACL says.
  select 'function-missing', 'public.' || want || '()'
  from r cross join unnest(${textArray(ALLOWED_FUNCTIONS)}) want
  where not exists (
    select 1 from fn f
     where f.allowed and f.proname = want and f.reachable and pg_catalog.has_function_privilege(r.oid, f.oid, 'EXECUTE'))
  union all
  select 'census', format('schemas=%s relations=%s functions=%s',
    (select count(*) from ns where not is_system),
    (select count(*) from rel where not is_system),
    (select count(*) from fn where nspname not in ('pg_catalog', 'information_schema')))
) findings
order by kind, object`
}

/** For the --prod arm only (a replay connects as postgres on purpose): a finding unless this session logged in and runs as
 * the checker. It names neither login: that is part of the connection string. */
export const WRONG_LOGIN_SQL = `select 'wrong-login' as kind, 'this connection does not log in and run as ${CHECKER_ROLE}' as object
where session_user <> '${CHECKER_ROLE}' or current_user <> '${CHECKER_ROLE}'`

/** A read that saw nothing reports no relation grant and no extra function, so an empty scan set fails the run. */
export function censusProblems(rows) {
  const census = rows.find((row) => row.kind === 'census')
  if (!census) return ['the query returned no census row — it did not run as written']
  const zero = /(schemas|relations|functions)=0(?!\d)/.exec(census.object)
  return zero ? [`census reports ${zero[1]}=0 — the scan set is empty, so "no findings" would mean nothing`] : []
}

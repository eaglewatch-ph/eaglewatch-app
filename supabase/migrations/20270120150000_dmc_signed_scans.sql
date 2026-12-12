-- supabase/migrations/20270120150000_dmc_signed_scans.sql
--
-- WHY (#2508): the signed paper copy of a DMC could only be attached by an admin (uploadSignedScan), and each upload overwrote the three
-- signed_* columns of dmc_documents, so an earlier scan was lost from the record. The Security Assistant (SA) holds the signed paper and must
-- be able to attach it for their own store, and the owner decided (2026-12-05) that replacing a scan keeps the old one: "there should be a
-- history, old scan is not removed".
--
-- WHAT (new objects, plus two rewritten storage policies and a trigger on dmc_documents, items 5 and 6; nothing is dropped):
--  1. public.dmc_signed_scans  the append-only history of signed copies, one row per upload (document_id, path, sha256, signer, signed date,
--     sign_method paper|digital, source sa|admin|client, uploader, upload time). RLS on. SELECT only, through ONE policy: a row is visible
--     exactly when its dmc_documents row is visible to the caller (the subquery runs under dmc_documents_staff_select, so an admin sees every
--     store, an SA / supervisor only the stores the ownership rule gives them, anyone else nothing) AND, for an admin-tier caller, the
--     'manhour-dmc' section is not read-restricted for them (the VIEW predicate of dmc_sign_tokens_staff_select, the same gate as the detail
--     page). authenticated holds SELECT and nothing else; service_role holds SELECT; nobody writes the table except the function below. anon
--     holds nothing. Left to #3175: dmc_documents / dmc_line_items SELECT still ignore that read restriction.
--     FK to dmc_documents is ON DELETE RESTRICT (NO ACTION): no app flow deletes a dmc_documents row (Regenerate VOIDS, never deletes; a grep of
--     app / lib / scripts / migrations finds no DELETE), the only way is a direct admin DELETE through dmc_documents_admin_all, and a history
--     that must never lose a scan is better protected by refusing that delete than by cascading it away (the old files stay in storage too).
--  2. Backfill: one row per existing paper-signed dmc_documents row (voided ones too, they are history). source 'admin' (the only flow until
--     now), uploaded_by null (never recorded), uploaded_at = the row's updated_at (best available).
--  3. public.dmc_attach_signed_scan(...)  the ONE write path, SECURITY DEFINER, service_role only, explicit actor (pattern: sa_save_dmc,
--     20261231100100). Both the SA action and the admin uploadSignedScan call it after uploading the file. In one transaction it locks the
--     document, checks the actor (SA: the store is in the WRITE set of dmc_owner_detachment_ids, same client, payroll / billing sheet, not
--     signed digitally; admin: the manhour-dmc EDIT predicate of 20270116101800, any sheet, a digital signature may still be replaced as
--     before), the sheet is not voided, the signed date is not in the future nor before the period began, the path sits under
--     '<detachment>/<period_code>/<type>/signed-...' with a strict file name and the object exists in the 'dmc-documents' bucket, then inserts
--     the history row, points the signed_* columns of the document at it and writes the audit row. A signed copy the document already carried
--     that is not yet in the history (a digital signature an admin replaces) is added first, so a replace never drops a copy.
--     A retried upload carries the same client_submission_id (unique, partial): the second call returns the first result (repeat = true) and
--     writes nothing; if a later copy has replaced that one meanwhile it returns superseded = true instead (also writing nothing). The notice for an SA upload is emitted by the app, not here.
--  4. notification_registry row dmc.signed_scan_by_sa (personal source, in_app; one notice per Manhour admin / manager, never the shared inbox).
--  5. dmc_documents_guard_signed_columns: a BEFORE INSERT OR UPDATE trigger that refuses a signed_* write by a session (authenticated / anon),
--     so a browser still on the previous build cannot overwrite the only reference to an earlier copy; the function, the client portal
--     (service client) and dmc_regenerate (definer) are unaffected.
--  6. Storage: dmc_documents_obj_select follows the same VIEW predicate; dmc_documents_obj_delete is closed to sessions (every removal in the
--     app uses the service client), so a stored copy the history points at can never be deleted or re-created under the same path.
--
-- ORDER: apply with or before the code that calls dmc_attach_signed_scan. Items 5 and 6 change behaviour the moment they are applied, before the new
-- code is live: the old admin / SA upload action (a session write of the signed_* columns) is refused, and no session can delete a dmc-documents
-- file, until the deploy lands.
-- ROLLBACK: roll the APP back first (both actions call the function), then
--   delete from public.notification_registry where source = 'personal' and key = 'dmc.signed_scan_by_sa';
--   drop trigger dmc_documents_guard_signed_columns on public.dmc_documents; drop function public.dmc_documents_guard_signed_columns();
--   alter policy dmc_documents_obj_select / dmc_documents_obj_delete on storage.objects back to their 20260827150000 / 20270116101800 bodies;
--   drop function public.dmc_attach_signed_scan(uuid, uuid, text, text, text, text, timestamptz, text, text, uuid);
--   drop table public.dmc_signed_scans;   -- the history rows go with it; the files stay in storage and dmc_documents keeps the latest scan.

set local lock_timeout = '5s';

-- 1. the history ------------------------------------------------------------------------------------------------------------------
create table public.dmc_signed_scans (
  id             uuid primary key default gen_random_uuid(),
  document_id    uuid not null references public.dmc_documents(id) on delete restrict,
  path           text not null,
  sha256         text,
  signed_by_name text,
  signed_at      timestamptz not null,
  sign_method    text not null default 'paper' check (sign_method in ('paper', 'digital')),
  source         text not null check (source in ('sa', 'admin', 'client')),
  uploaded_by    uuid references auth.users(id) on delete set null,
  uploaded_at    timestamptz not null default now(),
  -- one id per submit of the upload form, kept across its retries (a lost response must not record the same copy twice)
  client_submission_id uuid,
  constraint dmc_signed_scans_path_key unique (path)
);
create unique index dmc_signed_scans_submission_key on public.dmc_signed_scans (client_submission_id) where client_submission_id is not null;
create index idx_dmc_signed_scans_document on public.dmc_signed_scans (document_id, uploaded_at desc);
-- the on-delete-set-null FK needs its own index so an auth.users delete does not scan the table
create index idx_dmc_signed_scans_uploaded_by on public.dmc_signed_scans (uploaded_by);

alter table public.dmc_signed_scans enable row level security;

-- Visible exactly when the signed sheet itself is (the subquery is evaluated under the caller's RLS on dmc_documents), and an admin-tier
-- caller also needs the manhour-dmc VIEW right: the predicate of dmc_sign_tokens_staff_select (20270118130100), the detail page's canViewSection.
create policy dmc_signed_scans_select on public.dmc_signed_scans for select to authenticated
  using (
    (select public.is_active_user())
    and exists (select 1 from public.dmc_documents d where d.id = dmc_signed_scans.document_id)
    and (
      not (select public.is_admin_tier())
      or (select exists (
        select 1 from public.profiles p
         where p.id = (select auth.uid()) and p.status = 'active'
           and public.has_admin_tier_role(p.roles)
           and (
             p.roles && array['super_admin', 'department_manager']::text[]
             or exists (
               select 1 from unnest(p.admin_classifications) as cls(c)
                where not exists (select 1 from public.admin_section_restrictions r
                                   where r.classification = cls.c and r.section_key = 'manhour-dmc' and r.restricted_action in ('all', 'read'))
             )
           )
      ))
    )
  );

-- Supabase default privileges give service_role every right on a new table (TRUNCATE included); the one write path is dmc_attach_signed_scan (SECURITY DEFINER).
revoke all on public.dmc_signed_scans from public, anon, authenticated, service_role;
grant select on public.dmc_signed_scans to authenticated;
grant select on public.dmc_signed_scans to service_role;

-- 2. backfill ---------------------------------------------------------------------------------------------------------------------
insert into public.dmc_signed_scans (document_id, path, sha256, signed_by_name, signed_at, sign_method, source, uploaded_by, uploaded_at)
select d.id, d.signed_pdf_path, d.signed_pdf_sha256, d.signed_by_name, coalesce(d.signed_at, d.updated_at), 'paper', 'admin', null, d.updated_at
  from public.dmc_documents d
 where d.signed_pdf_path is not null and d.sign_method = 'paper'
on conflict (path) do nothing;

-- admin-tier-ok: dmc_attach_signed_scan — the admin tier is checked through has_admin_tier_role() plus the manhour-dmc edit predicate; the 'admin' literals in the body are the history source value and the audit_log.actor_role value it writes (super_admin, department_manager, admin), not a role test.
-- 3. the one write path -----------------------------------------------------------------------------------------------------------
create or replace function public.dmc_attach_signed_scan(
  p_actor          uuid,
  p_document_id    uuid,
  p_source         text,
  p_path           text,
  p_sha256         text,
  p_signed_by_name text,
  p_signed_at      timestamptz,
  p_ip             text default null,
  p_user_agent     text default null,
  p_client_submission_id uuid default null
)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $fn$
declare
  v_roles    text[];
  v_classes  text[];
  v_status  text;
  v_doc      public.dmc_documents%rowtype;
  v_dclient  uuid;
  v_pre      text;
  v_tail     constant text := '^signed-[0-9]+(-[0-9a-f-]{36})?\.(pdf|png|jpg)$';
  v_name     text := btrim(coalesce(p_signed_by_name, ''));
  v_scan     uuid;
  v_replaced boolean;
  v_ip       text;
  v_prev     record;
begin
  if p_source is null or p_source not in ('sa', 'admin')
     or p_document_id is null or p_path is null or p_signed_at is null
     or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
     or v_name = '' or char_length(v_name) > 120 then
    raise exception 'invalid input' using errcode = '22023';
  end if;

  -- the sheet, locked until commit: two attaches (or an attach and a Regenerate voiding it) take turns
  select * into v_doc from public.dmc_documents d where d.id = p_document_id for update;
  if not found then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  -- the actor
  select p.roles, p.status, p.admin_classifications into v_roles, v_status, v_classes from public.profiles p where p.id = p_actor;
  if not found or v_status is distinct from 'active' then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if p_source = 'sa' then
    if not ('sa' = any (coalesce(v_roles, '{}'::text[])))
       or public.has_admin_tier_role(coalesce(v_roles, '{}'::text[])) then
      raise exception 'not allowed' using errcode = '42501';
    end if;
    -- the store is the actor's (the WRITE set of the one ownership rule) and the sheet belongs to that store's client
    select det.client_id into v_dclient from public.detachments det where det.id = v_doc.detachment_id;
    if v_doc.detachment_id is null or not (v_doc.detachment_id = any (public.dmc_owner_detachment_ids(p_actor, true)))
       or v_dclient is null or v_dclient is distinct from v_doc.client_id then
      raise exception 'not allowed' using errcode = '42501';
    end if;
    -- an SA attaches a signed copy to the two sheets of the print page, never to a supplement, and never over the client's own signature
    if v_doc.period_type not in ('payroll', 'billing') or v_doc.sign_method is not distinct from 'digital' then
      raise exception 'not allowed' using errcode = '42501';
    end if;
  else
    -- an admin who may EDIT the 'manhour-dmc' section (the predicate of dmc_regenerate and the table policies, 20270116101800)
    if not public.has_admin_tier_role(coalesce(v_roles, '{}'::text[]))
       or not (
         coalesce(v_roles, '{}'::text[]) && array['super_admin', 'department_manager']::text[]
         or exists (
           select 1 from unnest(coalesce(v_classes, '{}'::text[])) as cls(c)
            where not exists (select 1 from public.admin_section_restrictions r
                               where r.classification = cls.c and r.section_key = 'manhour-dmc' and r.restricted_action in ('all', 'write'))
         )
       ) then
      raise exception 'not allowed' using errcode = '42501';
    end if;
  end if;

  -- a retry of an upload that already committed (the response was lost): hand back that result, write nothing. The sheet is locked, so two
  -- retries take turns; the id belongs to one sheet and one actor. If a later copy has since replaced that one (the sheet's current file is not
  -- the replayed row's), the old success would be a lie while the newer copy stays on file: answer 'superseded' instead, again writing nothing.
  -- A replay answers for the SAME submission only: another file (hash), signer or signing date under a used id is refused, never told "attached".
  if p_client_submission_id is not null then
    select s.id, s.document_id, s.uploaded_by, s.uploaded_at, s.path, s.sha256, s.signed_by_name, s.signed_at into v_prev from public.dmc_signed_scans s where s.client_submission_id = p_client_submission_id;
    if found then
      if v_prev.document_id is distinct from v_doc.id or v_prev.uploaded_by is distinct from p_actor then
        raise exception 'not allowed' using errcode = '42501';
      end if;
      if v_prev.sha256 is distinct from p_sha256 or v_prev.signed_by_name is distinct from v_name or v_prev.signed_at is distinct from p_signed_at then
        raise exception 'submission id already used for another copy' using errcode = 'EWD02';
      end if;
      if v_doc.signed_pdf_path is distinct from v_prev.path then
        return jsonb_build_object('superseded', true, 'document_id', v_doc.id, 'repeat', true);
      end if;
      return jsonb_build_object('scan_id', v_prev.id, 'document_id', v_doc.id, 'repeat', true,
        'replaced', exists (select 1 from public.dmc_signed_scans e where e.document_id = v_doc.id and e.uploaded_at < v_prev.uploaded_at));
    end if;
  end if;

  -- a void sheet takes no signed copy
  if v_doc.voided_at is not null then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  -- a signed date that is not in the future and not before the period began: both read as Manila calendar days (the form's rule), never as instants
  if (p_signed_at at time zone 'Asia/Manila')::date > (now() at time zone 'Asia/Manila')::date
     or (p_signed_at at time zone 'Asia/Manila')::date < v_doc.period_start then
    raise exception 'invalid input' using errcode = '22023';
  end if;

  -- the file: under this sheet's own folder with the strict signed-* name, and really in the bucket
  v_pre := v_doc.detachment_id::text || '/' || v_doc.period_code || '/' || v_doc.period_type || '/';
  if left(p_path, length(v_pre)) is distinct from v_pre or substr(p_path, length(v_pre) + 1) !~ v_tail then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  if not exists (select 1 from storage.objects o where o.bucket_id = 'dmc-documents' and o.name = p_path) then
    raise exception 'invalid input' using errcode = '22023';
  end if;

  -- writes: one transaction
  v_replaced := v_doc.signed_pdf_path is not null;
  if v_replaced and not exists (select 1 from public.dmc_signed_scans s where s.path = v_doc.signed_pdf_path) then
    -- the copy being replaced was never in the history (a digital signature): keep it there
    insert into public.dmc_signed_scans (document_id, path, sha256, signed_by_name, signed_at, sign_method, source, uploaded_by, uploaded_at)
    values (v_doc.id, v_doc.signed_pdf_path, v_doc.signed_pdf_sha256, v_doc.signed_by_name, coalesce(v_doc.signed_at, v_doc.updated_at),
            coalesce(v_doc.sign_method, 'paper'), case when v_doc.sign_method = 'digital' then 'client' else 'admin' end, null, v_doc.updated_at);
  end if;

  insert into public.dmc_signed_scans (document_id, path, sha256, signed_by_name, signed_at, sign_method, source, uploaded_by, client_submission_id)
  values (v_doc.id, p_path, p_sha256, v_name, p_signed_at, 'paper', p_source, p_actor, p_client_submission_id)
  returning id into v_scan;

  update public.dmc_documents
     set signed_pdf_path = p_path, signed_pdf_sha256 = p_sha256, sign_method = 'paper', signed_at = p_signed_at,
         signed_by_name = v_name, updated_at = now()
   where id = v_doc.id;

  -- shape = lib/audit-log logAuditEvent: the request's ip / user agent come in as arguments (the app reads them from the request headers);
  -- a malformed ip is stored as NULL, never an abort
  begin
    v_ip := host(nullif(btrim(p_ip), '')::inet);
  exception when others then
    v_ip := null;
  end;
  insert into public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  values (p_actor, (select lower(u.email) from auth.users u where u.id = p_actor),
          case when p_source = 'sa' then 'sa'
               when 'super_admin' = any (v_roles) then 'super_admin'
               when 'department_manager' = any (v_roles) then 'department_manager'
               else 'admin' end,
          'dmc.signed', 'dmc_documents', v_doc.id::text, v_ip, nullif(p_user_agent, ''),
          jsonb_build_object('sign_method', 'paper', 'signed_by_name', v_name, 'source', p_source, 'scan_id', v_scan, 'replaced', v_replaced));

  return jsonb_build_object('scan_id', v_scan, 'document_id', v_doc.id, 'replaced', v_replaced, 'repeat', false);
end
$fn$;
revoke all on function public.dmc_attach_signed_scan(uuid, uuid, text, text, text, text, timestamptz, text, text, uuid) from public, anon, authenticated;
grant execute on function public.dmc_attach_signed_scan(uuid, uuid, text, text, text, text, timestamptz, text, text, uuid) to service_role;

-- 4. the notice: one personal notice per Manhour admin / manager (a shared admin-inbox row would show the store and period to every admin) --
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, added_on, route_via_registry)
values
  ('personal', 'dmc.signed_scan_by_sa', 'DMC signed copy attached by a Security Assistant',
   'A Security Assistant attached the signed paper copy of a payroll or billing DMC. Open the DMC to check it.',
   'Manpower & Manhour', 'low', false, true, '{in_app}', false,
   '[{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"manhour"}]', '2026-12-05', true)
on conflict (source, key) do nothing;

-- 5. signed_* columns are not written by a session -------------------------------------------------------------------------------
-- A browser still on the previous build uploads through the session client and writes signed_pdf_path & co. straight into dmc_documents (the
-- editor policy allows it); a second such upload would overwrite the only reference to the first and neither would reach the history. SECURITY
-- INVOKER, so current_user is 'authenticated' / 'anon' for a raw PostgREST write and the owner / service_role for everything else (the
-- attach function, dmc_regenerate and the client portal's service client pass). Pattern: detachments_guard_sa_columns (20261010090000).
create function public.dmc_documents_guard_signed_columns()
returns trigger language plpgsql security invoker set search_path = ''
as $g$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.signed_pdf_path is not null or new.signed_pdf_sha256 is not null or new.signature_image_path is not null or new.sign_method is not null
       or new.signed_at is not null or new.signed_by_name is not null or new.signed_by_ip is not null or new.signed_by_ua is not null then
      raise exception using errcode = '42501', message = 'This page is out of date — reload it, then attach the signed copy again.';
    end if;
  elsif (new.signed_pdf_path, new.signed_pdf_sha256, new.signature_image_path, new.sign_method, new.signed_at, new.signed_by_name, new.signed_by_ip, new.signed_by_ua)
        is distinct from (old.signed_pdf_path, old.signed_pdf_sha256, old.signature_image_path, old.sign_method, old.signed_at, old.signed_by_name, old.signed_by_ip, old.signed_by_ua) then
    raise exception using errcode = '42501', message = 'This page is out of date — reload it, then attach the signed copy again.';
  end if;
  return new;
end
$g$;
revoke all on function public.dmc_documents_guard_signed_columns() from public, anon, authenticated;
grant execute on function public.dmc_documents_guard_signed_columns() to service_role;
create trigger dmc_documents_guard_signed_columns
  before insert or update on public.dmc_documents
  for each row execute function public.dmc_documents_guard_signed_columns();

-- 6. the bucket ------------------------------------------------------------------------------------------------------------------
-- Reading a stored copy follows the same VIEW predicate as the history (the app mints every link with the service client; no session reads the bucket).
alter policy dmc_documents_obj_select on storage.objects to authenticated
  using (
    bucket_id = 'dmc-documents'
    and (select public.is_active_user())
    and (select exists (
      select 1 from public.profiles p
       where p.id = (select auth.uid()) and p.status = 'active'
         and public.has_admin_tier_role(p.roles)
         and (
           p.roles && array['super_admin', 'department_manager']::text[]
           or exists (
             select 1 from unnest(p.admin_classifications) as cls(c)
              where not exists (select 1 from public.admin_section_restrictions r
                                 where r.classification = cls.c and r.section_key = 'manhour-dmc' and r.restricted_action in ('all', 'read'))
           )
         )
    ))
  );

-- No session deletes a stored copy: every removal in the app uses the service client, and a history row must keep resolving to its file
-- (there is no UPDATE policy, so a path cannot be re-created once it can no longer be deleted).
alter policy dmc_documents_obj_delete on storage.objects to authenticated
  using (false);

-- supabase/migrations/20260602_010000_single_post_recon_views.sql
-- OOS9 single-post sound-off x DTR reconciliation: fetch views.
-- security_invoker + service_role-only (read via the admin client behind
-- requireAdminSection('manhour')) — mirrors the v_manhour_archive hardening.

create or replace view public.v_single_post_dtr
with (security_invoker = true) as
select
  d.id, d.guard_id, e.full_name as guard_name,
  d.detachment_id, det.name as detachment_name, cl.name as client_name,
  d.work_date, d.status, d.shift, d.time_in, d.time_out,
  d.hours_worked, d.hours_rendered, d.confirmed_at,
  d.manually_edited_by, d.edit_reason_code, d.flag_type, d.source
from public.dtr_entries d
join public.detachments det on det.id = d.detachment_id and det.status = 'single_post'
left join public.employees e on e.id = d.guard_id
left join public.clients cl on cl.id = det.client_id;

create or replace view public.v_single_post_soundoffs
with (security_invoker = true) as
select
  s.id, s.guard_id, e.full_name as guard_name,
  s.detachment_id, s.type, s.shift, s.hours_rendered,
  s.photo_url, s.latitude, s.longitude, s.submitted_at, s.submitted_by,
  (s.submitted_at::date) as work_date
from public.guard_soundoffs s
join public.detachments det on det.id = s.detachment_id and det.status = 'single_post'
left join public.employees e on e.id = s.guard_id;

revoke all on public.v_single_post_dtr from anon, authenticated;
revoke all on public.v_single_post_soundoffs from anon, authenticated;
grant select on public.v_single_post_dtr to service_role;
grant select on public.v_single_post_soundoffs to service_role;

-- Aggregated rate-limit hits for the admin observability page at
-- /dashboard/admin/security/rate-limits. security_invoker = true so the
-- view inherits audit_log's RLS (super-admin only). The admin page queries
-- this via the service-role admin client to bypass that gate; requireAdmin
-- at the page level is the real access control.

create or replace view public.v_rate_limit_hits_recent
with (security_invoker = true)
as
select
  date_trunc('hour', created_at) as hour,
  metadata->>'limit_name' as limit_name,
  metadata->>'bucket_scope' as bucket_scope,
  count(*)::int as hits
from audit_log
where action = 'rate_limit.exceeded'
  and created_at > now() - interval '7 days'
group by 1, 2, 3;

grant select on public.v_rate_limit_hits_recent to service_role;

comment on view public.v_rate_limit_hits_recent is
  'Aggregated rate-limit hits for the admin observability dashboard. Queried only by the service-role admin client.';

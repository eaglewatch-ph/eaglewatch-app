-- Belt-and-suspenders for the malformed-audience crash fixed in
-- 20260624130000_fix_lead_assigned_audience.sql. The TS validator
-- (validateRegistryPatch) already rejects malformed audience targets on the UI
-- save path, but seed/import INSERTs bypass it — that's how the bad
-- specific_users-without-ids row got in. This CHECK enforces the same
-- structural rules at the database, so no write path can reintroduce a target
-- that crashes the Notification Settings render.
--
-- Rules mirrored from validateRegistryPatch:
--   * audience must be a JSON array
--   * every element is an object carrying a string `t`
--   * specific_users targets must carry an `ids` array
--   * class_admin / class_manager targets must carry a string `c`
-- Unknown `t` values are intentionally allowed (they render as an empty chip,
-- they don't crash) so adding a new target type in code never requires a
-- migration here. This deliberately does NOT enforce the soft "reaches nobody"
-- states (enabled-but-no-channel, custom-routing-but-empty-audience) — those are
-- legitimate transient configs and are surfaced by the notification-misconfig
-- anomaly card instead of hard-blocked.

create or replace function public.notification_audience_is_valid(audience jsonb)
returns boolean
language sql
immutable
as $$
  select case
    when audience is null then true
    when jsonb_typeof(audience) <> 'array' then false
    else coalesce(
      (
        -- coalesce the per-element predicate to false: an absent required key
        -- (e.g. specific_users with no `ids`) makes `... = 'array'` evaluate to
        -- SQL NULL, and `bool_and` would otherwise treat that as "unknown" and
        -- pass. coalesce(..., false) makes a missing key fail the element.
        select bool_and(coalesce(
          jsonb_typeof(elem) = 'object'
          and jsonb_typeof(elem -> 't') = 'string'
          and (
            (elem ->> 't') <> 'specific_users'
            or jsonb_typeof(elem -> 'ids') = 'array'
          )
          and (
            (elem ->> 't') not in ('class_admin', 'class_manager')
            or jsonb_typeof(elem -> 'c') = 'string'
          )
        , false))
        from jsonb_array_elements(audience) as elem
      ),
      true  -- empty array: no elements, vacuously valid
    )
  end
$$;

alter table public.notification_registry
  drop constraint if exists notification_registry_audience_valid;

alter table public.notification_registry
  add constraint notification_registry_audience_valid
  check (public.notification_audience_is_valid(audience));

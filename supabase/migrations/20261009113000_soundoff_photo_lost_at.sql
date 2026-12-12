-- photo_lost_at: mark sound-offs whose photo file was deleted by the orphan cleanup.
--
-- Until 20261008221500 / 20261009103000 the nightly cleanup-orphan-storage job
-- deleted photos that were still referenced: every arrival sound-off photo
-- (deployment_soundoffs was missing from get_orphan_storage_paths) and guard
-- sound-off photos that sat in a form draft for more than 24 h before submit.
-- Storage deletes cannot be undone, so the rows keep photo_url (tamper-risk
-- reads "no photo on record" from a NULL photo_url, which would be a false
-- flag) and gain a timestamp the UI uses to say "Photo no longer available"
-- instead of rendering a broken image or a dead link.
--
-- Updating only this column fires no sound-off trigger: the pre-update audit
-- snapshot and the DTR re-derive both compare type/shift/detachment/hours/
-- submitted_at/store/deleted_at, and updated_at is not trigger-maintained.
--
-- The backfill is a predicate, not a list of ids: a row is marked when its
-- photo_url names an object that is not in the photos bucket. On a from-zero
-- replay storage.objects is empty AND no row has a photo, so it updates 0 rows.

ALTER TABLE public.guard_soundoffs ADD COLUMN IF NOT EXISTS photo_lost_at timestamptz;
ALTER TABLE public.deployment_soundoffs ADD COLUMN IF NOT EXISTS photo_lost_at timestamptz;

COMMENT ON COLUMN public.guard_soundoffs.photo_lost_at IS
  'Set when the photo file behind photo_url no longer exists in storage (deleted by the orphan cleanup before 2026-10-09). photo_url is kept; the UI shows "Photo no longer available".';
COMMENT ON COLUMN public.deployment_soundoffs.photo_lost_at IS
  'Set when the photo file behind photo_url no longer exists in storage (deleted by the orphan cleanup before 2026-10-09). photo_url is kept; the UI shows "Photo no longer available".';

UPDATE public.guard_soundoffs g
   SET photo_lost_at = now()
 WHERE g.photo_url IS NOT NULL
   AND g.photo_lost_at IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM storage.objects o
      WHERE o.bucket_id = 'photos'
        AND o.name = regexp_replace(g.photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '')
   );

UPDATE public.deployment_soundoffs d
   SET photo_lost_at = now()
 WHERE d.photo_url IS NOT NULL
   AND d.photo_lost_at IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM storage.objects o
      WHERE o.bucket_id = 'photos'
        AND o.name = regexp_replace(d.photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '')
   );

-- The admin "Sound-off duplicates" page renders each copy's photo from this RPC's
-- jsonb; two of the guard sound-offs whose photo was lost sit in duplicate groups,
-- so the jsonb carries photo_lost_at too (null for sa_soundoffs, which lost none).
-- Body otherwise verbatim from 20260928170000 (live prosrc md5 548e505e9795c2109024cc52feaccc78).
create or replace function public.soundoff_duplicate_groups(p_max_gap_seconds integer default null)
returns table (
  group_id uuid,
  source text,
  person_id uuid,
  person_name text,
  detachment_name text,
  gap_seconds integer,
  soundoffs jsonb
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with groups as (
    select 'guard'::text as source,
           s.guard_id as person_id,
           (array_agg(s.detachment_id order by s.submitted_at, s.id))[1] as detachment_id,
           array_agg(s.id order by s.submitted_at, s.id) as ids,
           extract(epoch from max(s.submitted_at) - min(s.submitted_at))::integer as gap_seconds
    from public.guard_soundoffs s
    where s.deleted_at is null
    group by s.guard_id, s.type, s.shift,
             case when s.type = 'day_off' then null else s.detachment_id end,
             (s.submitted_at at time zone 'Asia/Manila')::date
    having count(*) > 1
    union all
    select 'sa'::text,
           s.sa_id,
           null::uuid,
           array_agg(s.id order by s.submitted_at, s.id),
           extract(epoch from max(s.submitted_at) - min(s.submitted_at))::integer
    from public.sa_soundoffs s
    where s.deleted_at is null
    group by s.sa_id, s.type, s.shift, (s.submitted_at at time zone 'Asia/Manila')::date
    having count(*) > 1
  )
  select g.ids[1] as group_id,
         g.source,
         g.person_id,
         coalesce(e.full_name, g.person_id::text) as person_name,
         d.name as detachment_name,
         g.gap_seconds,
         case g.source
           when 'guard' then (
             select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                      'detachment_id', r.detachment_id, 'photo_url', r.photo_url, 'photo_lost_at', r.photo_lost_at,
                      'latitude', r.latitude, 'longitude', r.longitude,
                      'edited', r.last_edited_by is not null)
                    order by r.submitted_at, r.id)
             from public.guard_soundoffs r where r.id = any (g.ids))
           else (
             select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                      'detachment_id', null, 'photo_url', r.photo_url, 'photo_lost_at', null,
                      'latitude', r.latitude, 'longitude', r.longitude,
                      'edited', r.last_edited_by is not null)
                    order by r.submitted_at, r.id)
             from public.sa_soundoffs r where r.id = any (g.ids))
         end as soundoffs
  from groups g
  left join public.employees e on e.id = g.person_id
  left join public.detachments d on d.id = g.detachment_id
  where p_max_gap_seconds is null or g.gap_seconds < p_max_gap_seconds
  order by g.gap_seconds, g.ids[1]
$$;

revoke all on function public.soundoff_duplicate_groups(integer) from public, anon, authenticated;
grant execute on function public.soundoff_duplicate_groups(integer) to service_role;

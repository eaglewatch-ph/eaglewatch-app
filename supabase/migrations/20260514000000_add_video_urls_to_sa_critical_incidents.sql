-- Allow critical incidents to attach evidence videos alongside photos.
-- Stored as storage paths in the existing public `photos` bucket
-- (incidents/video/{userId}/...), parallel to photo_urls. Browser-direct
-- upload is required because Vercel server actions cap request bodies
-- at 4.5 MB and even compressed mobile clips exceed that.

alter table public.sa_critical_incidents
  add column if not exists video_urls text[] not null default '{}';

comment on column public.sa_critical_incidents.video_urls is
  'Storage paths in the photos bucket pointing to evidence videos uploaded with the incident. Same browser-direct upload model as photo_urls.';

-- One stored form for photo and video links: the two switches of the conversion job, both seeded OFF.
--
-- ('admin', 'storage.media_link_conversion') lets the job convert saved links; ('admin', 'storage.media_link_restore') lets it put the old
-- values back. With both off it only reports. enabled is deliberately NOT updated on conflict: a re-run keeps a switch somebody set.
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Proof: scripts/sql-arms/20270421100000-media-link-conversion.mjs.
SET LOCAL lock_timeout = '2s';

INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'storage.media_link_conversion', 'Convert saved photo and video links to one form',
   'Night job that rewrites saved photo and video links into one form and keeps the old values. It works only while the clean-up of unused photos and videos is off. When this is off it changes nothing and only reports. Sends no notifications.',
   'Data & Storage', 'low', false, false, ARRAY['in_app']::text[], false, '[{"t":"owner"}]'::jsonb, false, '2027-01-02'),
  ('admin', 'storage.media_link_restore', 'Put the earlier photo and video links back',
   'Night job that undoes the link conversion: it puts the old value back on records not edited since. It works only while the clean-up of unused photos and videos is off. When this is off it changes nothing. Sends no notifications.',
   'Data & Storage', 'low', false, false, ARRAY['in_app']::text[], false, '[{"t":"owner"}]'::jsonb, false, '2027-01-02')
ON CONFLICT (source, key) DO NOTHING;

-- ---- postcondition ----------------------------------------------------------------------------------------------------------------
DO $verify_media_link_conversion_switches$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(k, ', ') INTO v_missing FROM unnest(ARRAY['storage.media_link_conversion', 'storage.media_link_restore']) AS k
   WHERE NOT EXISTS (SELECT 1 FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = k);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '% media_link_conversion_switches problem(s): %', 1, 'missing switch row: ' || v_missing;
  END IF;
END
$verify_media_link_conversion_switches$;

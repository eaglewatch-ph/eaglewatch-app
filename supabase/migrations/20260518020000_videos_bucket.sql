-- Dedicated `videos` bucket for SA Critical Incident video evidence. Mirrors
-- the policy shape of the `photos` bucket — public read (because video_urls
-- are embedded as public URLs in the UI) and authenticated INSERT.
--
-- Migration of the 2 existing mp4 videos + 3 mis-categorised photos (users
-- picked photo files via the videos input) is handled by
-- scripts/storage-cleanup/move-videos.mjs, which does the copy + DB
-- reference rewrite + delete-from-photos. Run that AFTER applying this
-- migration. Code change in lib/storage/upload-video.ts lands in the same
-- commit so new submissions go straight to the videos bucket.

INSERT INTO storage.buckets (id, name, public)
VALUES ('videos', 'videos', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "videos: authenticated upload" ON storage.objects;
CREATE POLICY "videos: authenticated upload"
  ON storage.objects FOR INSERT
  TO authenticated
  WITH CHECK (bucket_id = 'videos');

DROP POLICY IF EXISTS "videos: owner or higher read" ON storage.objects;
CREATE POLICY "videos: owner or higher read"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'videos'
    AND (
      (auth.uid())::text = (storage.foldername(name))[1]
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
         && ARRAY['admin','supervisor','sa']::text[]
    )
  );

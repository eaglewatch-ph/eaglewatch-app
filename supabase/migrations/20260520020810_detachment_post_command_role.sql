-- 20260520_020810_detachment_post_command_role.sql
-- Identifies which posts are the DC and ADC so MD-BDO pattern-check
-- knows which day-off column to apply per post.

ALTER TABLE public.detachment_posts
  ADD COLUMN IF NOT EXISTS command_role text
    CHECK (command_role IS NULL OR command_role IN ('dc','adc'));

-- Backfill: Inoza's seeded P1 (Detachment Commander) -> 'dc', P2 (Asst.) -> 'adc'.
UPDATE public.detachment_posts SET command_role = 'dc'
  WHERE post_name ILIKE '%detachment commander%' AND post_name NOT ILIKE '%asst%';
UPDATE public.detachment_posts SET command_role = 'adc'
  WHERE post_name ILIKE '%asst%commander%' OR post_name ILIKE '%assistant%commander%';

CREATE UNIQUE INDEX detachment_posts_one_dc_per_det
  ON public.detachment_posts (detachment_id) WHERE command_role = 'dc';
CREATE UNIQUE INDEX detachment_posts_one_adc_per_det
  ON public.detachment_posts (detachment_id) WHERE command_role = 'adc';

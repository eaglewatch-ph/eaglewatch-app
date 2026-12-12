-- -------------------------------------------------------
-- 009_batches_refactor.sql
-- Replaces single `batches` table (with specific dates) with two tables that
-- use day-of-month offsets that auto-repeat every month:
--   - payroll_batches:  batch_number, start_day, end_day, receive_hours_day, release_pay_day, active
--   - billing_batches:  batch_number, start_day, end_day, active
--
-- DESTRUCTIVE: drops the existing `batches` table and all its rows.
-- FK columns on detachments.batch_id and stores.batch_id become NULL for existing rows
-- and are repointed to payroll_batches.
-- -------------------------------------------------------

-- Drop existing FK constraints from detachments and stores
ALTER TABLE public.detachments DROP CONSTRAINT IF EXISTS detachments_batch_id_fkey;
ALTER TABLE public.stores      DROP CONSTRAINT IF EXISTS stores_batch_id_fkey;

-- Drop old batches table
DROP TABLE IF EXISTS public.batches CASCADE;

-- -------------------------------------------------------
-- payroll_batches
-- -------------------------------------------------------
CREATE TABLE public.payroll_batches (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_number       integer     NOT NULL UNIQUE,
  start_day          integer     NOT NULL CHECK (start_day BETWEEN 1 AND 31),
  end_day            integer     NOT NULL CHECK (end_day BETWEEN 1 AND 31),
  receive_hours_day  integer     NOT NULL CHECK (receive_hours_day BETWEEN 1 AND 31),
  release_pay_day    integer     NOT NULL CHECK (release_pay_day BETWEEN 1 AND 31),
  active             boolean     NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.payroll_batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY "payroll_batches: authenticated read" ON public.payroll_batches
  FOR SELECT TO authenticated USING (true);
CREATE POLICY "payroll_batches: admin write" ON public.payroll_batches
  FOR ALL TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- Seed 15 payroll batches mirroring the Glide app
INSERT INTO public.payroll_batches (batch_number, start_day, end_day, receive_hours_day, release_pay_day) VALUES
  (1,  1,  15, 16, 19),
  (2,  2,  16, 17, 20),
  (3,  3,  17, 18, 21),
  (4,  4,  18, 19, 22),
  (5,  5,  19, 20, 23),
  (6,  6,  20, 21, 24),
  (7,  7,  21, 22, 25),
  (8,  8,  22, 23, 26),
  (9,  9,  23, 24, 27),
  (10, 10, 24, 25, 28),
  (11, 11, 25, 26, 29),
  (12, 12, 26, 27, 30),
  (13, 13, 27, 28, 1),
  (14, 14, 28, 29, 2),
  (15, 15, 29, 30, 3);

-- -------------------------------------------------------
-- billing_batches
-- -------------------------------------------------------
CREATE TABLE public.billing_batches (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_number  integer     NOT NULL UNIQUE,
  start_day     integer     NOT NULL CHECK (start_day BETWEEN 1 AND 31),
  end_day       integer     NOT NULL CHECK (end_day BETWEEN 1 AND 31),
  active        boolean     NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.billing_batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY "billing_batches: authenticated read" ON public.billing_batches
  FOR SELECT TO authenticated USING (true);
CREATE POLICY "billing_batches: admin write" ON public.billing_batches
  FOR ALL TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- Seed 15 billing batches
INSERT INTO public.billing_batches (batch_number, start_day, end_day) VALUES
  (1,  1,  15),
  (2,  2,  16),
  (3,  3,  17),
  (4,  4,  18),
  (5,  5,  19),
  (6,  6,  20),
  (7,  7,  21),
  (8,  8,  22),
  (9,  9,  23),
  (10, 10, 24),
  (11, 11, 25),
  (12, 12, 26),
  (13, 13, 27),
  (14, 14, 28),
  (15, 15, 29);

-- -------------------------------------------------------
-- Repoint detachments.batch_id and stores.batch_id to payroll_batches
-- (existing rows will have NULL batch_id since the old IDs are gone)
-- -------------------------------------------------------
ALTER TABLE public.detachments
  ADD CONSTRAINT detachments_batch_id_fkey
  FOREIGN KEY (batch_id) REFERENCES public.payroll_batches(id) ON DELETE SET NULL;

ALTER TABLE public.stores
  ADD CONSTRAINT stores_batch_id_fkey
  FOREIGN KEY (batch_id) REFERENCES public.payroll_batches(id) ON DELETE SET NULL;

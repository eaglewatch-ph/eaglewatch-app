-- Promotion orders, part 1 of the database: the tables, who may read them, and a private bucket for the scanned papers.
--
-- One order is either made in the app (numbered, with signature lines) or typed in from a paper that already exists. It covers one or more sites, each with the
-- printed rows exactly as they appeared. A scanned file can hold several orders, so files and orders are joined through promotion_order_file_links.
--
-- Session roles only read. Every write goes through database functions (the files numbered after this one) and the service role.
-- Who reads: can_view_supervisor_records() (view of Clients or of HR). A file that no order is linked to also needs edit of Materials.
--
-- BACKOUT. Never drop a table that has rows. To remove everything (empty tables and an empty bucket only), after the files numbered after this one are backed out:
--   ALTER TABLE public.supervisor_position_history DROP CONSTRAINT supervisor_position_history_evidence_order_id_fkey;
--   DROP INDEX public.idx_supervisor_position_history_evidence_order;
--   DROP TABLE public.promotion_order_file_links, public.promotion_order_files, public.promotion_order_waivers, public.promotion_order_signatures,
--     public.promotion_order_lines, public.promotion_order_sites, public.promotion_orders, public.promotion_order_counters;
--   then delete the bucket "promotion-orders" through the storage API.

-- ---- 1. orders ----------------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.promotion_orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind               text NOT NULL CHECK (kind IN ('app', 'paper')),
  order_number       text UNIQUE,
  order_date         date NOT NULL,
  state              text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'signed', 'cancelled')),
  signed_at          timestamptz,
  header             jsonb,
  layout_version     integer,
  changes            jsonb,
  allowance_before   jsonb,
  allowance_after    jsonb,
  people_listed      boolean NOT NULL DEFAULT true,
  paper_fully_signed boolean,
  made_on            date NOT NULL DEFAULT ((clock_timestamp() AT TIME ZONE 'Asia/Manila')::date),
  request_key        uuid NOT NULL,
  batch_no           integer NOT NULL DEFAULT 1 CHECK (batch_no >= 1),
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  cancelled_by       uuid,
  cancelled_at       timestamptz,
  cancel_reason      text,
  version            integer NOT NULL DEFAULT 1,
  CONSTRAINT promotion_orders_request_batch UNIQUE (request_key, batch_no),
  CONSTRAINT promotion_orders_number_by_kind CHECK ((kind = 'app') = (order_number IS NOT NULL)),
  CONSTRAINT promotion_orders_cancelled_stamp CHECK ((state = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT promotion_orders_cancelled_reason CHECK (state <> 'cancelled' OR btrim(coalesce(cancel_reason, '')) <> ''),
  CONSTRAINT promotion_orders_signed_stamp CHECK (state <> 'signed' OR signed_at IS NOT NULL),
  CONSTRAINT promotion_orders_paper_only CHECK (paper_fully_signed IS NULL OR kind = 'paper')
);

-- ---- 2. the sites of an order and their printed rows --------------------------------------------------------------------------------------------------------
-- (order_id, detachment_id) is deliberately not unique: after two stores that shared an order are merged, both rows name the store that was kept.
CREATE TABLE IF NOT EXISTS public.promotion_order_sites (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id          uuid NOT NULL REFERENCES public.promotion_orders (id) ON DELETE CASCADE,
  site_no           integer NOT NULL CHECK (site_no >= 1),
  detachment_id     uuid REFERENCES public.detachments (id) ON DELETE SET NULL,
  detachment_name   text NOT NULL,
  location          text,
  previous_order_id uuid REFERENCES public.promotion_orders (id) ON DELETE SET NULL,
  CONSTRAINT promotion_order_sites_order_site_no UNIQUE (order_id, site_no)
);
CREATE INDEX IF NOT EXISTS idx_promotion_order_sites_detachment ON public.promotion_order_sites (detachment_id, order_id);
CREATE INDEX IF NOT EXISTS idx_promotion_order_sites_previous ON public.promotion_order_sites (previous_order_id);

CREATE TABLE IF NOT EXISTS public.promotion_order_lines (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id          uuid NOT NULL REFERENCES public.promotion_order_sites (id) ON DELETE CASCADE,
  print_no         integer NOT NULL CHECK (print_no >= 1),
  employee_id      uuid REFERENCES public.employees (id) ON DELETE SET NULL,
  name_printed     text NOT NULL,
  position         text,
  shift            text,
  label_printed    text,
  supervisor_since date,
  position_since   date,
  client_amount    numeric,
  agency_amount    numeric,
  amount_printed   text,
  amount_source    text NOT NULL CHECK (amount_source IN ('recorded', 'standard', 'none', 'not_on_paper'))
);
CREATE INDEX IF NOT EXISTS idx_promotion_order_lines_site ON public.promotion_order_lines (site_id, print_no);
CREATE INDEX IF NOT EXISTS idx_promotion_order_lines_employee ON public.promotion_order_lines (employee_id);

-- ---- 3. signature lines -------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.promotion_order_signatures (
  order_id      uuid NOT NULL REFERENCES public.promotion_orders (id) ON DELETE CASCADE,
  slot_no       integer NOT NULL CHECK (slot_no >= 1),
  role_label    text NOT NULL,
  name_printed  text NOT NULL,
  title_printed text,
  signed_on     date,
  ticked_by     uuid,
  ticked_at     timestamptz,
  PRIMARY KEY (order_id, slot_no)
);

-- ---- 4. uploaded files and the orders each one shows --------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.promotion_order_files (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state         text NOT NULL DEFAULT 'inbox' CHECK (state IN ('inbox', 'used', 'unreadable', 'discarded')),
  path          text NOT NULL UNIQUE,
  submission_id uuid NOT NULL UNIQUE,
  sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  mime          text NOT NULL,
  bytes         bigint NOT NULL CHECK (bytes > 0),
  reason        text,
  uploaded_by   uuid NOT NULL,
  uploaded_at   timestamptz NOT NULL DEFAULT now(),
  marked_by     uuid,
  marked_at     timestamptz,
  CONSTRAINT promotion_order_files_reason CHECK (state NOT IN ('unreadable', 'discarded') OR btrim(coalesce(reason, '')) <> '')
);
-- The same file cannot be waiting or in use twice; an unreadable or discarded one may be uploaded again.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_promotion_order_files_live_digest ON public.promotion_order_files (sha256) WHERE state IN ('inbox', 'used');

CREATE TABLE IF NOT EXISTS public.promotion_order_file_links (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id   uuid NOT NULL REFERENCES public.promotion_order_files (id) ON DELETE RESTRICT,
  order_id  uuid NOT NULL REFERENCES public.promotion_orders (id) ON DELETE CASCADE,
  page_no   integer CHECK (page_no >= 1),
  readable  boolean NOT NULL DEFAULT true,
  reason    text,
  linked_by uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  marked_by uuid,
  marked_at timestamptz,
  CONSTRAINT promotion_order_file_links_once UNIQUE (file_id, order_id)
);
CREATE INDEX IF NOT EXISTS idx_promotion_order_file_links_order ON public.promotion_order_file_links (order_id);

-- ---- 5. "no new order needed" and the yearly number counter -------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.promotion_order_waivers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments (id) ON DELETE CASCADE,
  order_id      uuid NOT NULL REFERENCES public.promotion_orders (id) ON DELETE CASCADE,
  fingerprint   text NOT NULL,
  reason        text NOT NULL CHECK (btrim(reason) <> ''),
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promotion_order_waivers_once UNIQUE (detachment_id, order_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_promotion_order_waivers_order ON public.promotion_order_waivers (order_id);

CREATE TABLE IF NOT EXISTS public.promotion_order_counters (
  year    integer PRIMARY KEY,
  last_no integer NOT NULL CHECK (last_no >= 0)
);

-- ---- 6. the history row's paper reference now names a real order --------------------------------------------------------------------------------------------
-- Added NOT VALID and validated on its own, so the history table is not held while it is scanned.
DO $fk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.supervisor_position_history'::regclass
                   AND conname = 'supervisor_position_history_evidence_order_id_fkey') THEN
    SET LOCAL lock_timeout = '5s';
    ALTER TABLE public.supervisor_position_history
      ADD CONSTRAINT supervisor_position_history_evidence_order_id_fkey
      FOREIGN KEY (evidence_order_id) REFERENCES public.promotion_orders (id) ON DELETE SET NULL NOT VALID;
    ALTER TABLE public.supervisor_position_history VALIDATE CONSTRAINT supervisor_position_history_evidence_order_id_fkey;
  END IF;
END
$fk$;
CREATE INDEX IF NOT EXISTS idx_supervisor_position_history_evidence_order
  ON public.supervisor_position_history (evidence_order_id) WHERE evidence_order_id IS NOT NULL;

-- ---- 7. comments --------------------------------------------------------------------------------------------------------------------------------------------
COMMENT ON TABLE public.promotion_orders IS
  'One promotion order: made in the app (kind app, numbered) or typed in from an existing paper (kind paper, no number). Its printed content is stored once and not rewritten.';
COMMENT ON COLUMN public.promotion_orders.header IS 'The final display text of the heading: site names, location, date and "generated" time.';
COMMENT ON COLUMN public.promotion_orders.layout_version IS 'Which print layout draws this order.';
COMMENT ON COLUMN public.promotion_orders.request_key IS 'Names one save: with batch_no, a repeated request finds the same orders instead of making new ones.';
COMMENT ON COLUMN public.promotion_orders.paper_fully_signed IS 'Paper orders only: whether the paper carries every signature. NULL: not answered.';
COMMENT ON COLUMN public.promotion_orders.version IS 'Goes up by one on every change of the order row, its files, signatures or state.';
COMMENT ON TABLE public.promotion_order_sites IS 'The sites an order covers, with the site name and location as printed.';
COMMENT ON COLUMN public.promotion_order_sites.previous_order_id IS 'The order of the same site that the changes were worked out against.';
COMMENT ON TABLE public.promotion_order_lines IS 'The printed rows of a site of an order.';
COMMENT ON COLUMN public.promotion_order_lines.print_no IS 'Row number on the sheet; rows that were printed as one share it.';
COMMENT ON COLUMN public.promotion_order_lines.employee_id IS 'NULL when the name on an old paper is not in the app, or the record was deleted.';
COMMENT ON TABLE public.promotion_order_signatures IS 'The signature lines printed on an order, and the day each was signed.';
COMMENT ON TABLE public.promotion_order_files IS 'One row per uploaded file in the bucket "promotion-orders".';
COMMENT ON COLUMN public.promotion_order_files.submission_id IS 'Names one upload, so a repeated request returns the same row.';
COMMENT ON TABLE public.promotion_order_file_links IS 'Which orders a file shows; one scan can hold several orders. readable is judged per order.';
COMMENT ON TABLE public.promotion_order_waivers IS 'A recorded reason why a site needs no new order for one particular difference from its newest order.';
COMMENT ON TABLE public.promotion_order_counters IS 'The last order number used in each year. No role reads or writes it directly: only SECURITY DEFINER functions do.';

-- ---- 8. who may read ----------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.promotion_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotion_order_sites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotion_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotion_order_signatures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotion_order_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotion_order_file_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotion_order_waivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotion_order_counters ENABLE ROW LEVEL SECURITY;

DO $policy$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'promotion_orders') THEN
    CREATE POLICY "promotion_orders: read with Clients or HR view"
      ON public.promotion_orders FOR SELECT TO authenticated
      USING ((SELECT public.can_view_supervisor_records()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'promotion_order_sites') THEN
    CREATE POLICY "promotion_order_sites: read with Clients or HR view"
      ON public.promotion_order_sites FOR SELECT TO authenticated
      USING ((SELECT public.can_view_supervisor_records()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'promotion_order_lines') THEN
    CREATE POLICY "promotion_order_lines: read with Clients or HR view"
      ON public.promotion_order_lines FOR SELECT TO authenticated
      USING ((SELECT public.can_view_supervisor_records()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'promotion_order_signatures') THEN
    CREATE POLICY "promotion_order_signatures: read with Clients or HR view"
      ON public.promotion_order_signatures FOR SELECT TO authenticated
      USING ((SELECT public.can_view_supervisor_records()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'promotion_order_waivers') THEN
    CREATE POLICY "promotion_order_waivers: read with Clients or HR view"
      ON public.promotion_order_waivers FOR SELECT TO authenticated
      USING ((SELECT public.can_view_supervisor_records()));
  END IF;
  -- The links policy must not read promotion_order_files: the files policy reads the links.
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'promotion_order_file_links') THEN
    CREATE POLICY "promotion_order_file_links: read with Clients or HR view"
      ON public.promotion_order_file_links FOR SELECT TO authenticated
      USING ((SELECT public.can_view_supervisor_records()));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'promotion_order_files') THEN
    CREATE POLICY "promotion_order_files: linked with the view, waiting ones with Materials edit"
      ON public.promotion_order_files FOR SELECT TO authenticated
      USING (
        (SELECT public.can_view_supervisor_records())
        AND (
          EXISTS (SELECT 1 FROM public.promotion_order_file_links l WHERE l.file_id = promotion_order_files.id)
          OR (SELECT public.can_edit_admin_section('materials'))
        )
      );
  END IF;
END
$policy$;

-- table-grant-ok: promotion_orders — read-only for every role; only SECURITY DEFINER functions write it
REVOKE ALL ON public.promotion_orders FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.promotion_orders TO authenticated, service_role;
-- table-grant-ok: promotion_order_sites — read-only for every role; only SECURITY DEFINER functions write it
REVOKE ALL ON public.promotion_order_sites FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.promotion_order_sites TO authenticated, service_role;
-- table-grant-ok: promotion_order_lines — read-only for every role; only SECURITY DEFINER functions write it
REVOKE ALL ON public.promotion_order_lines FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.promotion_order_lines TO authenticated, service_role;
-- table-grant-ok: promotion_order_signatures — read-only for every role; only SECURITY DEFINER functions write it
REVOKE ALL ON public.promotion_order_signatures FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.promotion_order_signatures TO authenticated, service_role;
-- table-grant-ok: promotion_order_files — read-only for every role; only SECURITY DEFINER functions write it
REVOKE ALL ON public.promotion_order_files FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.promotion_order_files TO authenticated, service_role;
-- table-grant-ok: promotion_order_file_links — read-only for every role; only SECURITY DEFINER functions write it
REVOKE ALL ON public.promotion_order_file_links FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.promotion_order_file_links TO authenticated, service_role;
-- table-grant-ok: promotion_order_waivers — read-only for every role; only SECURITY DEFINER functions write it
REVOKE ALL ON public.promotion_order_waivers FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.promotion_order_waivers TO authenticated, service_role;
-- table-grant-ok: promotion_order_counters — no role at all and no policy; only SECURITY DEFINER functions read and write it
REVOKE ALL ON public.promotion_order_counters FROM PUBLIC, anon, authenticated, service_role;

-- ---- 9. the bucket ------------------------------------------------------------------------------------------------------------------------------------------
-- Private, and no storage.objects policy: signed-in users and visitors can neither list, read nor write it. The server checks the file's row first and then
-- uploads or hands out a short-lived link with the service role.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'promotion-orders',
  'promotion-orders',
  false,
  10485760,  -- 10 MB
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
)
ON CONFLICT (id) DO NOTHING;

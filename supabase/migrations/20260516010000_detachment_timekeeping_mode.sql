-- Phase 0: Add timekeeping / DAR configuration columns to detachments
-- These drive the manhour audit system (Plan A).

ALTER TABLE detachments ADD COLUMN timekeeping_mode text NOT NULL DEFAULT 'phone_soundoff'
  CHECK (timekeeping_mode IN ('phone_soundoff','biometrics'));

ALTER TABLE detachments ADD COLUMN md_bdo_pattern text
  CHECK (md_bdo_pattern IS NULL OR md_bdo_pattern IN ('4:1','5:1','6:1'));

ALTER TABLE detachments ADD COLUMN dar_submit_deadline_minutes int NOT NULL DEFAULT 120;

ALTER TABLE detachments ADD COLUMN default_dar_layout text NOT NULL DEFAULT 'matrix'
  CHECK (default_dar_layout IN ('matrix','hourly_grid'));

-- Backfill: multi-supervisor detachments default to biometrics mode.
UPDATE detachments
   SET timekeeping_mode = 'biometrics'
 WHERE id IN (
   SELECT detachment_id
     FROM detachment_supervisors
    GROUP BY detachment_id
   HAVING count(*) > 1
 );

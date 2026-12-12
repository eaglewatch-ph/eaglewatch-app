-- Light up Arrival Sound-off: enable on every active detachment + default ON.
--
-- The per-detachment toggle (detachment form) remains the OPT-OUT. The global
-- ARRIVAL_SOUNDOFF_ENABLED env kill-switch is already true in prod. Enabling a
-- detachment with no Assignment Order activity surfaces nothing (obligations are
-- derived from acknowledged/deployed AO movements), so this is low-risk.
--
-- No GRANTs needed: this only sets a column default + updates existing rows on an
-- already-exposed table.

ALTER TABLE detachments
  ALTER COLUMN is_arrival_soundoff_enabled SET DEFAULT true;

UPDATE detachments
   SET is_arrival_soundoff_enabled = true
 WHERE status <> 'terminated'
   AND is_arrival_soundoff_enabled IS NOT TRUE;

-- 20260520_020800_detachment_command_day_off.sql
-- DC and ADC can take different fixed weekdays off at the same detachment.
-- NULL or 'standard' = follows the Equitable Day-off rule.

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS dc_day_off  text
    CHECK (dc_day_off IS NULL OR dc_day_off IN
      ('monday','tuesday','wednesday','thursday','friday','saturday','sunday','standard')),
  ADD COLUMN IF NOT EXISTS adc_day_off text
    CHECK (adc_day_off IS NULL OR adc_day_off IN
      ('monday','tuesday','wednesday','thursday','friday','saturday','sunday','standard'));

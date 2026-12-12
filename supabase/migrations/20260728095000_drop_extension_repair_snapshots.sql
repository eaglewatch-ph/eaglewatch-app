-- Retire the three extension-signals repair snapshots, together.
--
-- Owner accepted the repair on 2026-07-27 after eyeballing the Voided tab on
-- production (Extensions 779 / Undertime 1,223 in the default window; every row
-- a "Voided" pill, view-only, 0 Hrs).
--
-- They come out as a SET on purpose. `_bak_dtr_is_extension_20260727` is the
-- pre-Rule-C flag snapshot and the other two are the pre-D3/D4 queue snapshots;
-- keeping the Rule C one alongside was the only way to attribute a moved number
-- to Rule C rather than to the baseline repair. Once either is gone that
-- comparison is impossible, so there is no value in retiring them separately.
--
-- NOT dropped here (they belong to other threads, still under their own
-- acceptance): _bak_zabarte_soundoff_shift_20260727, _bak_zabarte_dtr_20260727,
-- _bak_dutyslot_det_20260701, _bak_dutyslot_idof_20260701.
--
-- IF EXISTS so a from-zero replay — where the creating migrations ran in the
-- same pass — and any re-run both succeed.

DROP TABLE IF EXISTS public._bak_dtr_is_extension_20260727;
DROP TABLE IF EXISTS public._bak_duty_extensions_20260728;
DROP TABLE IF EXISTS public._bak_undertime_reports_20260728;

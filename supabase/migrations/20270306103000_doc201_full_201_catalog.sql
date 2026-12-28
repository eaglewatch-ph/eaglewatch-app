-- 201 Files tab: the full old-app document catalog as document types (47 new rows).
--
-- Owner decisions 2026-12-23: the names are the old app's, as-is; HR types each expiry from the paper
-- (default_validity_months NULL); no Covid tests; "DI" and "Reality Timeline" keep the old names.
-- Expiring group = requires_expiry true, Non-expiring group = requires_expiry false.
-- is_required is FALSE on purpose: the chase lists, the missing-documents report, the digests and the
-- compliance counts must not start flagging every guard for 47 new papers. The 201 Files tab lists every
-- applicable active type whatever its is_required. Two types are supervisor-only (BSSC certificate,
-- Supervisors Day-off Memo); the rest apply to everyone.
-- sort_order runs after every existing type (10..80, 900 for the inactive resignation letter) in the
-- old app's order: 1010.. Expiring, 2010.. Non-expiring.
--
-- hr_only true and chase_hard_copy false (owner decisions 2026-12-23) are named here, not left to the column defaults: run before
-- 20270306102000_doc201_hr_only_types.sql, which adds the two columns, this file stops on the missing column and adds nothing.
--
-- Idempotent and replay-safe: ON CONFLICT (key) DO NOTHING, no RAISE, no prod-keyed assertions, no
-- grant or policy changes. Existing keys (security_license, nbi_clearance, police_clearance, drug_test,
-- neuro_psych, medical_cert, chest_xray, barangay_clearance, training_sbr, firearms_license,
-- resignation_letter) are untouched and keep their labels.
-- BACKOUT: UPDATE public.document_types SET is_active = false WHERE key IN (...) (never delete: records
-- may reference them).
INSERT INTO public.document_types
  (key, label, default_validity_months, requires_expiry, is_required, applies_to, reminder_days, sort_order, is_active, hr_only, chase_hard_copy)
VALUES
  ('pltc_certificate', 'Pre-Licensing (PLTC) Certificate', NULL, true, false, 'all', '{60,30,7}', 1010, true, true, false),
  ('rtc_certificate', 'Re-Training Course (RTC) Certificate', NULL, true, false, 'all', '{60,30,7}', 1020, true, true, false),
  ('bssc_certificate', 'Basic Security Supervisory (BSSC) Certificate', NULL, true, false, 'supervisor', '{60,30,7}', 1030, true, true, false),
  ('opening_closing_pltc_rtc_bbsc', 'Opening & Closing (PLTC/RTC/BBSC)', NULL, true, false, 'all', '{60,30,7}', 1040, true, true, false),
  ('in_service_enhancement_certificate', 'In-Service Enhancement Certificate', NULL, true, false, 'all', '{60,30,7}', 1050, true, true, false),
  ('opening_closing_in_service_enhancement', 'Opening & Closing (In-Service Enhancement)', NULL, true, false, 'all', '{60,30,7}', 1060, true, true, false),
  ('firing_certificate', 'Firing Certificate', NULL, true, false, 'all', '{60,30,7}', 1070, true, true, false),
  ('di', 'DI', NULL, true, false, 'all', '{60,30,7}', 1080, true, true, false),
  ('reality_timeline', 'Reality Timeline', NULL, true, false, 'all', '{60,30,7}', 1090, true, true, false),
  ('digital_surveillance_specialist_course', 'Digital Surveillance Specialist Course', NULL, true, false, 'all', '{60,30,7}', 1100, true, true, false),
  ('psychological_aptitude_exam', 'Psychological & Aptitude Exam', NULL, true, false, 'all', '{60,30,7}', 1110, true, true, false),
  ('emergency_first_responder', 'Emergency First Responder', NULL, true, false, 'all', '{60,30,7}', 1120, true, true, false),
  ('vaccine_card', 'Vaccine Card', NULL, false, false, 'all', '{60,30,7}', 2010, true, true, false),
  ('bio_data', 'Bio-Data', NULL, false, false, 'all', '{60,30,7}', 2020, true, true, false),
  ('sachs_and_bulatao', 'Sachs and Bulatao', NULL, false, false, 'all', '{60,30,7}', 2030, true, true, false),
  ('employment_contract', 'Employment Contract', NULL, false, false, 'all', '{60,30,7}', 2040, true, true, false),
  ('background_information', 'Background Information', NULL, false, false, 'all', '{60,30,7}', 2050, true, true, false),
  ('diploma', 'Diploma', NULL, false, false, 'all', '{60,30,7}', 2060, true, true, false),
  ('transcript_of_records', 'Transcript of Records', NULL, false, false, 'all', '{60,30,7}', 2070, true, true, false),
  ('birth_certificate', 'Birth Certificate', NULL, false, false, 'all', '{60,30,7}', 2080, true, true, false),
  ('marriage_certificate', 'Certificate of Marriage', NULL, false, false, 'all', '{60,30,7}', 2090, true, true, false),
  ('certificate_of_employment', 'Certificate of Employment', NULL, false, false, 'all', '{60,30,7}', 2100, true, true, false),
  ('past_employment', 'Past Employment', NULL, false, false, 'all', '{60,30,7}', 2110, true, true, false),
  ('other_trainings', 'Other Trainings', NULL, false, false, 'all', '{60,30,7}', 2120, true, true, false),
  ('mcdo_sl1_certificate', 'Mcdo SL1 Certificate', NULL, false, false, 'all', '{60,30,7}', 2130, true, true, false),
  ('mcdo_sl2_certificate', 'Mcdo SL2 Certificate', NULL, false, false, 'all', '{60,30,7}', 2140, true, true, false),
  ('commendation_certificates', 'Commendation Certificates', NULL, false, false, 'all', '{60,30,7}', 2150, true, true, false),
  ('medical_checkup', 'Medical Check-up', NULL, false, false, 'all', '{60,30,7}', 2160, true, true, false),
  ('tin', 'TIN', NULL, false, false, 'all', '{60,30,7}', 2170, true, true, false),
  ('philhealth', 'Philhealth', NULL, false, false, 'all', '{60,30,7}', 2180, true, true, false),
  ('pagibig', 'Pagibig', NULL, false, false, 'all', '{60,30,7}', 2190, true, true, false),
  ('sss', 'SSS', NULL, false, false, 'all', '{60,30,7}', 2200, true, true, false),
  ('tardiness_memo', 'Tardiness Memo', NULL, false, false, 'all', '{60,30,7}', 2210, true, true, false),
  ('discipline_memo', 'Discipline Memo', NULL, false, false, 'all', '{60,30,7}', 2220, true, true, false),
  ('biometrics_fraud_one_finger_print_policy', 'Biometrics Fraud One Finger Print Policy', NULL, false, false, 'all', '{60,30,7}', 2230, true, true, false),
  ('using_cellphone_memo', 'Using Cellphone Memo', NULL, false, false, 'all', '{60,30,7}', 2240, true, true, false),
  ('documented_dishonesty_rule', 'Documented Dishonesty Rule', NULL, false, false, 'all', '{60,30,7}', 2250, true, true, false),
  ('biometric_memo', 'Biometric Memo', NULL, false, false, 'all', '{60,30,7}', 2260, true, true, false),
  ('safety_awareness_training', 'Safety Awareness Training', NULL, false, false, 'all', '{60,30,7}', 2270, true, true, false),
  ('failure_to_intervene', 'Failure to Intervene', NULL, false, false, 'all', '{60,30,7}', 2280, true, true, false),
  ('promissory_notes', 'Promissory Notes', NULL, false, false, 'all', '{60,30,7}', 2290, true, true, false),
  ('sosia_memo_uniform_paraphernalia', 'Sosia Memo About Uniform and Paraphernalia', NULL, false, false, 'all', '{60,30,7}', 2300, true, true, false),
  ('sosia_memo_ddo', 'Sosia Memo About DDO', NULL, false, false, 'all', '{60,30,7}', 2310, true, true, false),
  ('supervisors_dayoff_memo', 'Supervisors Day-off Memo', NULL, false, false, 'supervisor', '{60,30,7}', 2320, true, true, false),
  ('sop_lost_and_found_items', 'STANDARD OPERATING PROCEDURE Handling of Lost and Found Items', NULL, false, false, 'all', '{60,30,7}', 2330, true, true, false),
  ('dayoff_confirmation_policy', 'Dayoff Confirmation Policy & Procedure', NULL, false, false, 'all', '{60,30,7}', 2340, true, true, false),
  ('flowchart_leave_related_violations', 'FLOWCHART: PROCESSING LEAVE-RELATED VIOLATIONS', NULL, false, false, 'all', '{60,30,7}', 2350, true, true, false)
ON CONFLICT (key) DO NOTHING;

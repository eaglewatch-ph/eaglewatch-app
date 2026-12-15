-- 7th-Day Duty approval, PR A task 5: the notification_registry rows, one per notifiable event kind of the plan (Part 5 F). All are PERSONAL notices (one row per recipient, resolved at
-- delivery from CURRENT access by a later PR), IN-APP ONLY, and DISABLED: nothing is sent until that PR's migration enables them. The key is `seven_day.<event>`, the name of the
-- seven_day_events.event that triggers it (decisions: approved / returned / rejected / reopened, to the submitter; advance requests use the same keys through their own events).
--   created / restored / site_changed / overdue  -> the SAs of the site          submitted / resubmitted / advance_submitted / advance_resubmitted / advance_applied -> the approvers
--   approved / returned / rejected / reopened     -> the submitter(s)              voided (an approved or rejected day)  -> the submitter + the decider       repeat -> the discipline audience
-- The audience column stays [] on purpose: recipients are computed from access at delivery time, not from a static target list.
--
-- ROLLBACK: delete from public.notification_registry where source = 'personal' and key like 'seven_day.%';

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, added_on, route_via_registry)
values
  ('personal', 'seven_day.created', '7th-day duty: new days to justify',
   'New 7th-or-later straight duty days appeared for guards at your sites and need a reason. One notice per site and check, listing the guards.',
   'Compliance & Discipline', 'medium', true, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.restored', '7th-day duty: day is a 7th-day duty again',
   'A day that had stopped counting as a 7th-day duty counts again and needs a fresh reason and approval.',
   'Compliance & Discipline', 'medium', true, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.site_changed', '7th-day duty: day moved to another site',
   'A corrected record moved a 7th-day duty day to another detachment; the earlier approval no longer applies and a fresh reason is needed.',
   'Compliance & Discipline', 'medium', true, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.overdue', '7th-day duty: still waiting for a reason',
   'A 7th-day duty day has been waiting for a reason (or for the returned reason to be fixed) for more than 48 hours. One reminder per waiting period.',
   'Compliance & Discipline', 'high', true, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.voided', '7th-day duty: a decided day no longer counts',
   'A day that was already approved or rejected stopped being a 7th-day duty after a record correction. Sent to who justified it and who decided it.',
   'Compliance & Discipline', 'medium', false, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.submitted', '7th-day duty: reason waiting for approval',
   'A Security Assistant justified 7th-day duty days that are waiting for an approver.',
   'Compliance & Discipline', 'medium', true, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.resubmitted', '7th-day duty: returned reason resubmitted',
   'A returned 7th-day duty reason was corrected and is waiting for an approver again.',
   'Compliance & Discipline', 'medium', true, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.advance_submitted', '7th-day duty: advance request waiting for approval',
   'A Security Assistant asked in advance for a guard''s coming 7th straight duty day; the request is waiting for an approver.',
   'Compliance & Discipline', 'medium', true, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.advance_resubmitted', '7th-day duty: advance request resubmitted',
   'A returned advance request was corrected and is waiting for an approver again.',
   'Compliance & Discipline', 'medium', true, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.advance_applied', '7th-day duty: advance request applied to a day',
   'An advance request was matched to the guard''s 7th straight duty day and its decision now applies to that day.',
   'Compliance & Discipline', 'low', false, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.approved', '7th-day duty: reason approved',
   'An approver approved the reason you gave for 7th-day duty days (or for an advance request).',
   'Compliance & Discipline', 'low', false, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.returned', '7th-day duty: reason returned',
   'An approver returned your reason for 7th-day duty days (or an advance request) with a note; fix it and send it again.',
   'Compliance & Discipline', 'medium', true, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.rejected', '7th-day duty: reason rejected',
   'An approver rejected your reason for 7th-day duty days (or an advance request). The days are marked for discipline.',
   'Compliance & Discipline', 'medium', false, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.reopened', '7th-day duty: decision reopened',
   'An approver reopened a decision on 7th-day duty days you justified; it is waiting for a new decision.',
   'Compliance & Discipline', 'low', false, false, '{in_app}', true, '[]', '2026-12-15', false),
  ('personal', 'seven_day.repeat', '7th-day duty: third streak in a month',
   'A guard reached the third separate 7th-day duty streak in one month; flagged for discipline review.',
   'Compliance & Discipline', 'high', true, false, '{in_app}', true, '[]', '2026-12-15', false)
on conflict (source, key) do nothing;

// Proofs for 20270320100000_monthly_cron_stale_hours_reset.sql: the saved 30 h stale windows of the two monthly cron jobs are removed, so
// their 774 h default applies.
//
// The failure each arm catches (production): a legacy value left in place keeps the monthly job reading as stale (and reminding daily); a delete
// that is too wide drops another job's setting or a window somebody chose; a cast of non-numeric text aborts the apply.
// The fixture holds only app_settings; every row is synthetic.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const payload = fs.readFileSync('supabase/migrations/20270320100000_monthly_cron_stale_hours_reset.sql', 'utf8')

const fixture = `
CREATE TABLE public.app_settings (key text PRIMARY KEY, value text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
`

const RECALIBRATE = 'cron.health.experience-drain-recalibrate.stale_hours'
const NUDGE = 'cron.health.experience-milestone-nudge.stale_hours'
const OTHER_JOB = 'cron.health.ddo-automation.stale_hours'

const save = (key, value) => `INSERT INTO public.app_settings (key, value) VALUES ('${key}', '${value}');`
/** Assert the whole table: exactly these [key, value] rows are left. */
const assertRows = (...rows) => `
DO $t$ DECLARE v text; BEGIN
  SELECT coalesce(string_agg(key || '=' || value, ',' ORDER BY key COLLATE "C"), '') INTO v FROM public.app_settings;
  IF v <> '${rows.map(([k, val]) => `${k}=${val}`).sort().join(',')}' THEN RAISE EXCEPTION 'app_settings rows left: %', v; END IF;
END $t$;`

const legacy = save(RECALIBRATE, '30') + save(NUDGE, '400') + save(OTHER_JOB, '30')

export default {
  fixture,
  payload,
  arms: [
    { name: 'pre-repair: without the payload the legacy values stay', payload: '', setup: legacy,
      check: assertRows([OTHER_JOB, '30']), expectError: 'app_settings rows left:' },
    { name: 'legacy 30 and 400 of the two monthly jobs are removed; another job\'s 30 stays', setup: legacy,
      check: assertRows([OTHER_JOB, '30']), expect: 'pass' },
    { name: 'a window above the old 400 limit stays', setup: save(RECALIBRATE, '780') + save(NUDGE, '401'),
      check: assertRows([RECALIBRATE, '780'], [NUDGE, '401']), expect: 'pass' },
    { name: 'a non-numeric or empty value stays and raises nothing', setup: save(RECALIBRATE, 'thirty') + save(NUDGE, ''),
      check: assertRows([RECALIBRATE, 'thirty'], [NUDGE, '']), expect: 'pass' },
    { name: 'with neither monthly key saved, the delete (run twice) is a no-op', setup: save(OTHER_JOB, '30'), payload: `${payload}\n${payload}`,
      check: assertRows([OTHER_JOB, '30']), expect: 'pass' },
    { name: 'a second run after the delete changes nothing', setup: legacy + save('cron.health.other.stale_hours', '780'),
      payload: `${payload}\n${payload}`, check: assertRows([OTHER_JOB, '30'], ['cron.health.other.stale_hours', '780']), expect: 'pass' },
  ],
}

// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270401100200_cctv_form_date_follows_file: ci_stamp_cctv_steps restamps the CCTV form date only when the form is ANOTHER FILE. Comparing
// link text, the same file written another way would move the date (or invent one where it is empty).
import fs from 'node:fs'
import { asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const CANON = fs.readFileSync('supabase/migrations/20270401100000_media_link_canonical.sql', 'utf8')
const MIG = fs.readFileSync('supabase/migrations/20270401100200_cctv_form_date_follows_file.sql', 'utf8')
const SRC = 'supabase/migrations/20260904100000_ci_case_hygiene.sql'
const src = fs.readFileSync(SRC, 'utf8')
const tFrom = src.indexOf('drop trigger if exists trg_ci_stamp_cctv_steps')
const before = src.slice(src.indexOf('create or replace function public.ci_stamp_cctv_steps()'), tFrom)
const tEnd = 'execute function public.ci_stamp_cctv_steps();'
const trigger = src.slice(tFrom, src.indexOf(tEnd, tFrom) + tEnd.length)
const COMMENT = '    -- url appeared or changed: restamp unless the user typed a date in this save\n'
if (!before.includes(COMMENT)) throw new Error('fixture: the predecessor comment line moved')

const fixture = `
CREATE TABLE public.sa_critical_incidents (id bigserial PRIMARY KEY, note text,
  cctv_requested boolean, cctv_requested_at timestamptz, cctv_form_url text, cctv_form_uploaded_at timestamptz,
  cctv_given_to_police boolean, cctv_given_at timestamptz);
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.sa_critical_incidents TO authenticated, service_role;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;
${before}
${trigger}
`
const PUB = 'https://demo.supabase.co/storage/v1/object/public/photos/incidents/cctv/a/form.pdf'
const APP = '/media/photos/incidents/cctv/a/form.pdf'
const OTHER = '/media/photos/incidents/cctv/a/other.pdf'
const DAY = "'2026-01-02T03:04:05Z'::timestamptz"
const at = 'SELECT cctv_form_uploaded_at FROM public.sa_critical_incidents WHERE note = \'x\''
const set = (sql) => `UPDATE public.sa_critical_incidents SET ${sql} WHERE note = 'x';`

const flow = (as) => `
${as}
INSERT INTO public.sa_critical_incidents (note, cctv_form_url) VALUES ('x', '${PUB}');
${assert(`(${at}) IS NOT NULL`, 'cctv: a new form must be stamped')}
${set(`cctv_form_uploaded_at = ${DAY}`)}
${set(`cctv_form_url = '${APP}'`)}
${assert(`(${at}) = ${DAY}`, 'cctv: the same file as an app link must keep its date')}
${set(`cctv_form_url = '${PUB}'`)}
${assert(`(${at}) = ${DAY}`, 'cctv: the same file as a public link again must keep its date')}
${set('cctv_form_uploaded_at = NULL')}
${set(`cctv_form_url = '${APP}'`)}
${assert(`(${at}) IS NULL`, 'cctv: the same file must not invent a date that is empty today')}
${set(`cctv_form_url = '${OTHER}'`)}
${assert(`(${at}) IS NOT NULL`, 'cctv: another file must be stamped')}
${set(`cctv_form_uploaded_at = ${DAY}`)}
${set(`cctv_form_url = 'https://example.test/sheet'`)}
${assert(`(${at}) > ${DAY}`, 'cctv: an outside link is another file')}
${set('cctv_form_url = NULL')}
${assert(`(${at}) IS NULL`, 'cctv: a removed form loses its date')}
${asPostgres}
DELETE FROM public.sa_critical_incidents;
`
const both = `${flow(asAuth(1))}\n${flow(asService)}`
const NEW = `${CANON}\n${MIG}`

export default {
  fixture,
  payload: NEW,
  arms: [
    { name: 'pre-fix: the same file as an app link moves the date', payload: CANON, check: both, expectError: 'cctv: the same file as an app link must keep its date' },
    { name: 'the date follows the file, as authenticated and as service_role', check: both, expect: 'pass' },
    { name: 'the body without the comment line (the other known starting body) is accepted', setup: before.replace(COMMENT, ''), check: both, expect: 'pass' },
    { name: 're-apply is a no-op: the guard accepts this file own body', payload: `${NEW}\n${MIG}`, check: both, expect: 'pass' },
    { name: 'predecessor guard: a changed ci_stamp_cctv_steps makes the migration raise and change nothing', setup: before.replace(COMMENT, '    -- someone else\n'), check: '', expectError: 'guard_cctv_form_date: ci_stamp_cctv_steps is not the body' },
    { name: 'deny: without EXECUTE on media_link_canonical a signed-in save of another form fails', inject: 'REVOKE EXECUTE ON FUNCTION public.media_link_canonical(text, text) FROM authenticated;', check: flow(asAuth(1)), expectError: 'permission denied for function media_link_canonical' },
  ],
}

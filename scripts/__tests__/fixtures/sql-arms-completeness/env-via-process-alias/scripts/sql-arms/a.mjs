import fs from 'node:fs'
import proc from 'node:process'

const alias = process
void fs.readFileSync(proc.env.SQL_ARMS_FIXTURE_FILE ?? 'supabase/migrations/ok.sql', 'utf8')
void fs.readFileSync(alias.env.SQL_ARMS_FIXTURE_FILE ?? 'supabase/migrations/ok.sql', 'utf8')
export default { fixture: '', payload: 'select 1', arms: [] }

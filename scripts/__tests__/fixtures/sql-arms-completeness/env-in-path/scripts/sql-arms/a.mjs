import fs from 'node:fs'

void fs.readFileSync(process.env.SQL_ARMS_FIXTURE_FILE ?? 'supabase/migrations/ok.sql', 'utf8')
export default { fixture: '', payload: 'select 1', arms: [] }

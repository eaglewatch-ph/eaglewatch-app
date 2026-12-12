import fs from 'node:fs'

void fs.readFileSync('supabase/migrations/gone.sql', 'utf8')
export default { fixture: '', payload: 'select 1', arms: [] }

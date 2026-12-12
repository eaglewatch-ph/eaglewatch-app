import fs from 'node:fs'
export default fs.readFileSync('supabase/migrations/ok.sql', 'utf8')

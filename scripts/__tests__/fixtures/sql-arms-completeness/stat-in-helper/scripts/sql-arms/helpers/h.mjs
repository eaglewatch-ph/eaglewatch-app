import fs from 'node:fs'
export default fs.statSync('supabase/migrations/ok.sql').size

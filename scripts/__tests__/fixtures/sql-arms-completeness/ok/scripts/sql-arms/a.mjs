import fs from 'node:fs'
import h from './helpers/h.mjs'
import { t } from './helpers/t.ts'
const sql = fs.readFileSync('supabase/migrations/ok.sql', 'utf8')
void sql
void h
void t
export default { fixture: '', payload: 'select 1', arms: [] }

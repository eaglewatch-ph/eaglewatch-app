import os, { tmpdir } from 'node:os'
import h from './helpers/h.mjs'
// os.tmpdir() is allowed (the read recorder allows it too); a name that merely contains "version" or "show all" is no host probe.
void os.tmpdir()
void tmpdir()
void h
export default { fixture: '', payload: 'select 1', arms: [{ check: "select tg_enforce_single_open_tier_version(), 'show all rows', pg_catalog.pg_class" }] }

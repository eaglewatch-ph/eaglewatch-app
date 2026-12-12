// Legacy naive day bounds — the debt ledger for `npm run lint:day-bounds`
// (`scripts/check-naive-day-bounds.mjs`; the shape and every exemption are in
// `scripts/lib/naive-day-bounds-matchers.mjs`).
//
// Counted per file, EXACTLY. The only edit this file wants is a number going
// DOWN (you replaced a naive bound with `phtDayBoundsUtc`) or an entry going
// away (the file is gone). A number going UP is a new naive bound — use the
// helper or opt out in place with `// day-bounds-ok: <reason>`. Never add a
// file here for new code. Regenerate after a sweep with `--print-baseline`.
// Snapshot: 2026-09-30 (empty after the Manila day-bounds sweep).
export const BASELINE = {}

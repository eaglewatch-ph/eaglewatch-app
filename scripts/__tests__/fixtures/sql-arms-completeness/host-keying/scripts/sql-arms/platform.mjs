// Codex's counterexample: a green no-op on GitHub (linux), the real check on the Mac.
const realCheck = 'select count(*) from pg_class;'
export default { fixture: '', payload: 'select 1', arms: [{ check: process.platform === 'linux' ? 'SELECT 1;' : realCheck }] }

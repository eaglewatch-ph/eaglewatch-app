// lib/offline/employees-owner.ts
// Meta keys for the `employees` picker store. The store holds a per-user scoped roster
// (names, guard codes), so it carries an owner stamp (`meta.employeesOwner`, a user id) that
// readers compare with the session cookie read NOW (A0). The seeder commits the clear, the rows
// and the stamp in ONE transaction (picker-cache.ts), so the store is never half-written or mis-owned.
// Zero imports: shared by the seeder, the reader and the sign-out clear.
export const EMPLOYEES_OWNER_META_KEY = 'employeesOwner'
export const EMPLOYEES_SYNCED_META_KEY = 'employeesSyncedAt'

// lib/dar/column-groups.ts
// Column groups for the DAR dashboard table. Hidden via CSS class injection.

import { writeStorageJson } from '@/lib/safe-storage';

export const DAR_COLUMN_GROUPS = [
  { id: 'payroll',    label: 'Payroll (Cut-off, DMC, Salary)', cssClass: 'col-payroll' },
  { id: 'mismatch',   label: 'Mismatch',                       cssClass: 'col-mismatch' },
  { id: 'posts',      label: 'Posts active today',             cssClass: 'col-posts' },
  { id: 'supervisors', label: 'Supervisors + Coverage',        cssClass: 'col-sups' },
  { id: 'readiness',  label: 'Readiness',                     cssClass: 'col-readiness' },
  { id: 'submitted',  label: 'Submitted at / by',              cssClass: 'col-submitted' },
  { id: 'daysWithout', label: 'Days without DAR',              cssClass: 'col-days-without' },
] as const;

export type DarColumnId = typeof DAR_COLUMN_GROUPS[number]['id'];

const LS_KEY = 'dar-dashboard-cols-hidden';

export function readHiddenCols(): Set<DarColumnId> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(LS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

export function writeHiddenCols(hidden: Set<DarColumnId>): void {
  // Best-effort: a device with site data blocked just won't remember the
  // hidden columns between loads. It must not throw into the DAR table.
  writeStorageJson(LS_KEY, Array.from(hidden));
}

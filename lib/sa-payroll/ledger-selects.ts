// lib/sa-payroll/ledger-selects.ts
// The columns the SA payroll ledger reads, ONE definition for both loaders
// (ledger-loader.ts per SA, ledger-batch.ts per batch). The batch loader prefixes
// its partition key. Extra columns the grid builder needs (store_id, category,
// client_id) ride along harmlessly on the batch side.
// The typed visit span columns of an SP inspection (#1638): one definition for the ledger and the SA payroll day page.
export const SP_VISIT_COLUMNS = 'visit_date, end_date, start_time, end_time'
// The typed visit span columns of a Detachment inspection (sa_inspections_det + sa_inspections_planet_sports_det): time_in/time_out are the clock times.
export const DET_VISIT_COLUMNS = 'visit_date, end_date, time_in, time_out'

export const LEDGER_SELECTS = {
  sp: `id, submitted_at, time_spent_mins, ${SP_VISIT_COLUMNS}, store_id, detachments(name, client_id, clients(name))`,
  det: `id, submitted_at, time_spent_mins, ${DET_VISIT_COLUMNS}, detachment_id, detachments(name, client_id, clients(name))`,
  other: 'id, activity_date, end_date, time_in, time_out, category, detachment_id, detachments(name, client_id, clients(name))',
  incidents: 'id, incident_date, time_spent_mins, detachment_id, detachments(name, client_id, clients(name))',
  soundoffs: 'id, submitted_at, status, type, shift',
  coverups: 'id, detachment_id, store_id, work_date, time_in, time_out, hours_worked, shift, status, detachments!detachment_id(name, clients(name))',
} as const

export const withKey = (key: 'sa_id' | 'guard_id', select: string) => `${key}, ${select}`

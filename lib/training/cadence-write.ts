// lib/training/cadence-write.ts
// Pure, EDGE-SAFE. NO server-only / next imports — shared by the resolver tests and the
// admin server actions. Shapes a training_cadence_overrides row from admin input, enforcing
// the table's two CHECK constraints (one-target, interval-consistent) in JS for clean errors.
import type { CadenceUnit } from './cadence'
import type { CadenceClearImpact } from './cadence-preview'

export interface CadenceWriteInput {
  curriculumId: string
  moduleId?: string | null
  detachmentId?: string | null
  clientId?: string | null
  mode: 'interval' | 'never'
  value?: number | null
  unit?: CadenceUnit | null
}

export interface CadenceRow {
  curriculum_id: string
  module_id: string | null
  detachment_id: string | null
  client_id: string | null
  mode: 'interval' | 'never'
  refresher_interval_value: number | null
  refresher_interval_unit: CadenceUnit | null
}

/** The override row a clear was previewed on, and what the box said clearing it would change. The clear is refused when
 *  either differs, so a setting saved since is left alone. */
export interface CadenceExpected {
  id: string
  mode: 'interval' | 'never'
  value: number | null
  unit: CadenceUnit | null
  impact: CadenceClearImpact
}

export type CadenceWriteResult = { ok: true; row: CadenceRow } | { ok: false; error: string }

export function buildCadenceRowPayload(input: CadenceWriteInput): CadenceWriteResult {
  const hasDet = !!input.detachmentId
  const hasClient = !!input.clientId
  if (hasDet === hasClient) {
    return { ok: false, error: 'Pick exactly one target — a detachment or a client.' }
  }
  if (input.mode !== 'interval' && input.mode !== 'never') {
    return { ok: false, error: 'Invalid cadence mode.' }
  }

  const common = {
    curriculum_id: input.curriculumId,
    module_id: input.moduleId ?? null,
    detachment_id: input.detachmentId ?? null,
    client_id: input.clientId ?? null,
  }

  if (input.mode === 'never') {
    return { ok: true, row: { ...common, mode: 'never', refresher_interval_value: null, refresher_interval_unit: null } }
  }

  const value = input.value
  const unit = input.unit
  if (value === null || value === undefined || unit === null || unit === undefined) {
    return { ok: false, error: 'Set both a refresher interval number and a unit.' }
  }
  if (!Number.isInteger(value) || value < 1) {
    return { ok: false, error: 'The refresher interval must be a whole number of at least 1.' }
  }
  if (unit !== 'months' && unit !== 'days') {
    return { ok: false, error: 'Unit must be months or days.' }
  }
  return { ok: true, row: { ...common, mode: 'interval', refresher_interval_value: value, refresher_interval_unit: unit } }
}

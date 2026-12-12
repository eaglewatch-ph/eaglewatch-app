// lib/training/cadence-summary.ts
// PURE: summarise, per module, which assignment targets override that module's own
// refresher cadence. The admin ModuleEditor shows only `training_modules.refresher_*`
// (the module's own default), so a track cadence set in the Assignment panel looked
// like it hadn't saved. This derives the same per-target answer the runtime resolver
// (lib/training/cadence.ts resolveCadence) would give, for display only.
//
// Within a single target, a per-module override beats that target's track-level
// override — mirroring candidateRank's scope bit (module 0 < track 1).

export type CadenceUnit = 'months' | 'days'

export interface CadenceTargetLike {
  id: string
  name: string
  cadence: { mode: 'interval' | 'never'; value: number | null; unit: CadenceUnit | null } | null
  moduleOverrides: Array<{ moduleId: string; mode: 'interval' | 'never'; value: number | null; unit: CadenceUnit | null }>
}

export interface CadenceNote {
  targetId: string
  targetName: string
  kind: 'client' | 'detachment'
  /** which override level supplied this value */
  scope: 'track' | 'module'
  mode: 'interval' | 'never'
  value: number | null
  unit: CadenceUnit | null
}

/** Every target that overrides `moduleId`'s own cadence, most-specific target first
 *  (detachments before clients, matching resolveCadence's target precedence). */
export function moduleCadenceNotes(
  view: { detachments: CadenceTargetLike[]; clients: CadenceTargetLike[] } | null | undefined,
  moduleId: string,
): CadenceNote[] {
  if (!view) return []
  const notes: CadenceNote[] = []
  const collect = (targets: CadenceTargetLike[], kind: 'client' | 'detachment') => {
    for (const t of targets) {
      const perModule = t.moduleOverrides.find((o) => o.moduleId === moduleId)
      const src = perModule ?? t.cadence
      if (!src) continue // inherits the module default — nothing to say
      notes.push({
        targetId: t.id,
        targetName: t.name,
        kind,
        scope: perModule ? 'module' : 'track',
        mode: src.mode,
        value: src.mode === 'never' ? null : src.value,
        unit: src.mode === 'never' ? null : src.unit,
      })
    }
  }
  collect(view.detachments ?? [], 'detachment')
  collect(view.clients ?? [], 'client')
  return notes
}

/** "every 4 months" / "never re-certify" */
export function describeCadence(note: Pick<CadenceNote, 'mode' | 'value' | 'unit'>): string {
  if (note.mode === 'never') return 'never re-certify'
  if (note.value == null || note.unit == null) return 'inherits module default'
  return `every ${note.value} ${note.unit}`
}

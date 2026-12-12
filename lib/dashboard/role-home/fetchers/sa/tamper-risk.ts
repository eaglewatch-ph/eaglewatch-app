import { computeTamperRisk } from '@/lib/tamper-risk'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { selectInChunks } from '@/lib/supabase/chunked-in'

export type TamperFlag = {
  id: string
  level: 'high' | 'medium'
  reasons: string[]
  detachmentId: string | null
}

/**
 * Today's (PHT) guard start sound-offs at the SA's detachments, scored via
 * computeTamperRisk. Only `type='start'` rows are checked (day-off = not on
 * duty → computeTamperRisk returns null for those anyway, but we filter early).
 * detachmentIds are chunked ≤50 via selectInChunks (an SA can own many dets).
 */
export async function getSaTamperRiskSoundoffs(
  supabase: unknown,
  detachmentIds: string[],
): Promise<{ flags: TamperFlag[]; high: number; medium: number }> {
  if (detachmentIds.length === 0) return { flags: [], high: 0, medium: 0 }

  const { gteUtc, lteUtc } = phtDayBoundsUtc(getRequestTodayPHT())
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any

  type SoundoffRow = {
    id: string
    detachment_id: string | null
    latitude: number | null
    longitude: number | null
    photo_url: string | null
    type: string
  }

  const rows = await selectInChunks<SoundoffRow>(
    detachmentIds,
    (chunk) =>
      sb
        .from('guard_soundoffs')
        .select('id, detachment_id, latitude, longitude, photo_url, type')
        .eq('type', 'start')
        .in('detachment_id', chunk)
        .gte('submitted_at', gteUtc)
        .lte('submitted_at', lteUtc)
        .is('deleted_at', null),
  )

  const flags: TamperFlag[] = []
  for (const r of rows) {
    const risk = computeTamperRisk({
      latitude: r.latitude,
      longitude: r.longitude,
      photoUrl: r.photo_url,
      isOnDuty: true,
    })
    if (risk) {
      flags.push({
        id: r.id,
        level: risk.level,
        reasons: risk.reasons,
        detachmentId: r.detachment_id ?? null,
      })
    }
  }

  return {
    flags,
    high: flags.filter((f) => f.level === 'high').length,
    medium: flags.filter((f) => f.level === 'medium').length,
  }
}

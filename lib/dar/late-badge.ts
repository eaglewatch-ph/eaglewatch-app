export type LateTier = 'on_time' | 'mount' | 'duty';
export type LateClassification = { tier: LateTier; minutes: number };

export function classifyLate(
  arrived: Date,
  shiftStart: Date,
  mountingCutoffMinutes: number,
): LateClassification {
  const arrivedMs = arrived.getTime();
  const startMs = shiftStart.getTime();
  const cutoffMs = startMs - mountingCutoffMinutes * 60_000;

  if (arrivedMs <= cutoffMs) {
    return { tier: 'on_time', minutes: 0 };
  }
  if (arrivedMs < startMs) {
    const minutes = Math.max(0, Math.round((arrivedMs - cutoffMs) / 60_000));
    return { tier: 'mount', minutes };
  }
  const minutes = Math.max(0, Math.round((arrivedMs - startMs) / 60_000));
  return { tier: 'duty', minutes };
}

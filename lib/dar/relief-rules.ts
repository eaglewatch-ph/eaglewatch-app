export type ReliefTier = 'on_time' | 'slightly_late' | 'severely_late';
export type ReliefClassification = { tier: ReliefTier; minutes: number };

export function classifyReliefLateness(
  arrived: Date,
  expected: Date,
  bufferMinutes: number,
): ReliefClassification {
  const arrivedMs = arrived.getTime();
  const expectedMs = expected.getTime();
  const bufferEndMs = expectedMs + bufferMinutes * 60_000;
  const minutes = Math.max(0, Math.round((arrivedMs - expectedMs) / 60_000));

  if (arrivedMs <= bufferEndMs) return { tier: 'on_time', minutes };

  const minutesPastBuffer = Math.round((arrivedMs - bufferEndMs) / 60_000);
  if (minutesPastBuffer <= 30) return { tier: 'slightly_late', minutes };
  return { tier: 'severely_late', minutes };
}

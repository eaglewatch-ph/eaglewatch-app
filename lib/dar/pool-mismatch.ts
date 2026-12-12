// lib/dar/pool-mismatch.ts
export type MismatchKind = 'match' | 'overshoot' | 'shortfall';

export type ClassifyInput = {
  permanent: number;       // count of permanent posts rendered today × shift
  temporary: number;       // count of temporary posts rendered today × shift
  idofPermanent: number;   // IDOF authorized permanent count for today's DOW × shift
  idofTotal: number;       // IDOF authorized permanent + temporary count
};

/**
 * Classifies the per-shift mismatch between the rendered pool and IDOF.
 * Priority: overshoot > shortfall > match. Overshoot blocks submit (Type A);
 * shortfall allows + notifies (Type B); match is silent (Type C).
 */
export function classifyMismatch(input: ClassifyInput): MismatchKind {
  if (input.permanent > input.idofPermanent) return 'overshoot';
  const rendered = input.permanent + input.temporary;
  if (rendered < input.idofTotal) return 'shortfall';
  return 'match';
}

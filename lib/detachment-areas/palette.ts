// lib/detachment-areas/palette.ts
// Shared area accent palette so the DAR section border, the breakdown-pill
// swatch, and any future area chrome agree on a color for a given area.
export const AREA_PALETTE = ['#2563eb', '#7c3aed', '#d97706', '#059669', '#db2777', '#0891b2'];

/** Accent for an area: its stored color, else a palette color by its ORDER
 *  index within summariseAreas().areas (ungrouped = index 0 when present). */
export function areaAccent(color: string | null, orderIndex: number): string {
  return color ?? AREA_PALETTE[orderIndex % AREA_PALETTE.length];
}

/** A faint tinted background derived from an accent, for the area-header fill.
 *  Only 6-digit hex accepts the '14' (~8%) alpha suffix; any other form (a
 *  3-digit hex / rgb() / named color a future PR3 color picker might store)
 *  falls back to no tint so the CSS stays valid instead of silently breaking. */
export function areaAccentTint(accent: string): string {
  return /^#[0-9a-fA-F]{6}$/.test(accent) ? accent + '14' : 'transparent';
}

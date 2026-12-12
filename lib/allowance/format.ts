// lib/allowance/format.ts
// Moved from lib/promotion-order/format.ts. Renders a stored allowance value:
// numeric strings become PHP-formatted; literal text passes through.

const PHP_FMT = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP', maximumFractionDigits: 0 })

export function formatAllowance(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === '') return '—'
  const trimmed = String(raw).trim()
  if (trimmed === '-' || trimmed === '—') return '—'
  const num = Number(trimmed.replace(/[,\s]/g, ''))
  if (Number.isFinite(num)) return PHP_FMT.format(num)
  return trimmed
}
